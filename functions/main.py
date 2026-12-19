from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import time
import traceback as tb
from datetime import datetime, timezone
import urllib.error
import urllib.request
from io import BytesIO

from firebase_functions import firestore_fn, https_fn, options, scheduler_fn
from PIL import Image, ImageEnhance, ImageFilter, UnidentifiedImageError
import vtracer

import firebase_admin
from firebase_admin import auth as fb_auth, firestore as fb_firestore

if not firebase_admin._apps:
    firebase_admin.initialize_app()


SVG_SIZE_LIMIT_BYTES = 15 * 1024
MAX_UPLOAD_BYTES = 10 * 1024 * 1024   # Guard anti-abuso: rechaza subidas > 10 MB
MAX_INPUT_DIM = 512                   # GT7 no aprovecha detalle > 512px; capear acelera todo
DEFAULT_OPTIONS = {
    'colormode': 'color',
    'hierarchical': 'stacked',
    'mode': 'spline',
    'filter_speckle': 4,
    'color_precision': 6,
    'layer_difference': 16,
    'corner_threshold': 60,
    'length_threshold': 4.0,
    'max_iterations': 10,
    'splice_threshold': 45,
    'path_precision': 2,
}


def _parse_int(form, key, default):
    raw_value = form.get(key)
    if raw_value in (None, ''):
        return default

    try:
        return int(float(raw_value))
    except (TypeError, ValueError):
        return default


def _parse_float(form, key, default):
    raw_value = form.get(key)
    if raw_value in (None, ''):
        return default

    try:
        return float(raw_value)
    except (TypeError, ValueError):
        return default


def _minify_svg(svg_text: str) -> str:
    svg_text = re.sub(r'<\?xml[^>]*\?>', '', svg_text, flags=re.IGNORECASE)
    svg_text = re.sub(r'<!--[\s\S]*?-->', '', svg_text, flags=re.DOTALL)
    svg_text = svg_text.replace('\r', '').replace('\n', '')
    svg_text = re.sub(r'>\s+<', '><', svg_text)
    svg_text = re.sub(r'\s{2,}', ' ', svg_text)
    return svg_text.strip()


def _ensure_viewbox(svg_text: str) -> str:
    """Garantiza un viewBox en el <svg>. GT7 lo necesita para escalar el vinilo
    correctamente en el editor; algunas salidas de vtracer solo traen width/height."""
    if re.search(r'viewBox\s*=', svg_text, flags=re.IGNORECASE):
        return svg_text

    tag_match = re.search(r'<svg\b[^>]*>', svg_text, flags=re.IGNORECASE)
    if not tag_match:
        return svg_text

    svg_tag = tag_match.group(0)
    width_match = re.search(r'width\s*=\s*"?(\d+(?:\.\d+)?)', svg_tag, flags=re.IGNORECASE)
    height_match = re.search(r'height\s*=\s*"?(\d+(?:\.\d+)?)', svg_tag, flags=re.IGNORECASE)
    if not (width_match and height_match):
        return svg_text

    viewbox = f'viewBox="0 0 {width_match.group(1)} {height_match.group(1)}"'
    new_tag = svg_tag[:-1] + f' {viewbox}>'
    return svg_text.replace(svg_tag, new_tag, 1)


_SVG_NUM = r'-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?'


def _fmt_num(v: float) -> str:
    """Número con 2 decimales como mucho y sin ceros sobrantes: 0.50 → .5"""
    s = f'{v:.2f}'.rstrip('0').rstrip('.')
    if s in ('-0', ''):
        return '0'
    if s.startswith('0.'):
        return s[1:]
    if s.startswith('-0.'):
        return '-' + s[2:]
    return s


def _join_nums(prev: str, nums) -> str:
    """Encadena números con el mínimo de separadores: el signo menos ya separa,
    y un «.5» tras un número que ya lleva punto también."""
    out = ''
    for n in nums:
        texto = prev + out
        if texto and texto[-1] not in 'MLCmlcz' and not n.startswith('-') \
                and not (n.startswith('.') and re.search(r'\.\d*$', texto)):
            out += ' '
        out += n
    return out


def _compact_path_d(d: str, tx: float, ty: float) -> str:
    """Reescribe el `d` de vtracer (M/L/C/Z absolutos + translate) en relativo.

    Mismo dibujo con un ~40 % menos de texto: coordenadas relativas (números
    cortos), comandos repetidos implícitos y la traslación sumada al trazo.
    Las relativas se calculan sobre coordenadas ya redondeadas, así que el
    error de redondeo no se acumula a lo largo del trazo.
    """
    tokens = re.findall(r'[MLCZmlcz]|' + _SVG_NUM, d)
    out = ''
    prev = None            # último comando escrito
    cx = cy = sx = sy = 0.0
    primero = True
    i = 0
    while i < len(tokens):
        cmd = tokens[i].upper()
        i += 1
        if cmd == 'Z':
            out += 'z'
            prev = 'z'
            cx, cy = sx, sy
            continue
        n = 6 if cmd == 'C' else 2
        while i < len(tokens) and tokens[i] not in 'MLCZmlcz':
            vals = [float(t) for t in tokens[i:i + n]]
            i += n
            vals = [round(v + (tx if k % 2 == 0 else ty), 2) for k, v in enumerate(vals)]
            if primero:
                c, nums = 'M', [_fmt_num(vals[0]), _fmt_num(vals[1])]
                primero = False
            else:
                c = cmd.lower()
                nums = [_fmt_num(vals[k] - (cx if k % 2 == 0 else cy)) for k in range(n)]
            cx, cy = vals[-2], vals[-1]
            if c in ('M', 'm'):
                sx, sy = cx, cy
            # Tras un moveto relativo, los pares siguientes son lineto relativos
            # implícitos. Tras la «M» absoluta inicial serían absolutos: ahí la
            # «l» se escribe siempre.
            implicito = prev == c or (prev == 'm' and c == 'l')
            if not implicito:
                out += c
            out += _join_nums(out, nums)
            prev = c
            if c in ('M', 'm'):
                cmd, n = 'L', 2
    return out


def _compact_svg(svg_text: str) -> str:
    """Compacta los <path> de vtracer sin cambiar el dibujo (ver _compact_path_d).

    Con logos densos es la diferencia entre entrar en 15 KB con 8-10 colores a
    384 px o tener que bajar a 6 colores y 320 px, que es donde se pierden la
    cara, los auriculares y el volante del logo de Fantasmas Team.
    """
    def compactar(m):
        tag = m.group(0)
        d = re.search(r'\sd="([^"]*)"', tag)
        t = re.search(r'transform="translate\(\s*(' + _SVG_NUM + r')[ ,]+(' + _SVG_NUM + r')\s*\)"', tag)
        # Cualquier otra transformación se deja tal cual
        if not d or ('transform=' in tag and not t):
            return tag
        tx, ty = (float(t.group(1)), float(t.group(2))) if t else (0.0, 0.0)
        fill = re.search(r'fill="([^"]*)"', tag)
        color = (fill.group(1) if fill else '#000').lower()
        corto = re.fullmatch(r'#([0-9a-f])\1([0-9a-f])\2([0-9a-f])\3', color)
        if corto:
            color = '#' + ''.join(corto.groups())
        return f'<path d="{_compact_path_d(d.group(1), tx, ty)}" fill="{color}"/>'

    svg_text = re.sub(r'<path\b[^>]*/>', compactar, svg_text)
    return svg_text.replace(' version="1.1"', '', 1)


def _preprocess_for_tracing(image: Image.Image, quantize_colors, denoise_size: int) -> Image.Image:
    """Reduce la complejidad del raster ANTES de vectorizar, preservando la transparencia.

    - denoise_size: tamaño del filtro de mediana (0 = off, 3 = ligero, 5 = fuerte)
      que funde el ruido/textura fotográfica.
    - quantize_colors: colapsa la imagen a una paleta pequeña (colores planos),
      lo que reduce drásticamente el nº de paths sin perder resolución espacial.
      Antes de cuantizar se realza saturación/contraste para separar los colores
      del logo (ej. amarillo) de fondos apagados/oscuros y evitar que se fundan.

    Es la palanca clave para logos con textura/degradados: permite mantener 256-384px
    en vez de bajar a 128px (que es lo que arruina la nitidez).

    El alfa se deja siempre en opaco/transparente, en todos los intentos. Los
    PNG con el fondo quitado por una herramienta automática traen el interior
    con alfa 248-254 que varía píxel a píxel, y el reescalado vuelve a crear
    bordes semitransparentes aunque el original no los tuviera. vtracer separa
    cada alfa distinto en su propia región: con un logo así (el de Desh Bourne)
    un intento generaba un SVG de 23 MB con el mismo trazo repetido 590 veces,
    la función pasaba de 256 MB de memoria y Cloud Run respondía 503 sin más.
    Binarizado, ese mismo intento queda en 52 KB.
    """
    alpha = image.getchannel('A').point(lambda v: 255 if v >= 128 else 0)

    if not denoise_size and not quantize_colors:
        out = image.copy()
        out.putalpha(alpha)
        return out

    rgb = image.convert('RGB')

    if denoise_size:
        rgb = rgb.filter(ImageFilter.MedianFilter(size=denoise_size))

    if quantize_colors:
        rgb = ImageEnhance.Color(rgb).enhance(1.3)      # +saturación: el color del logo "salta"
        rgb = ImageEnhance.Contrast(rgb).enhance(1.12)  # +contraste: separa del fondo apagado
        rgb = rgb.quantize(colors=quantize_colors, method=Image.FASTOCTREE).convert('RGB')

    out = rgb.convert('RGBA')
    out.putalpha(alpha)
    return out


def _build_attempt_ladder(base_speckle: int, base_color: int, requested_precision: int, forced_quantize=None):
    """Escalera de intentos ordenada de MENOR a MAYOR agresividad.

    Estrategia: priorizar la REDUCCIÓN DE COLOR (cuantización + denoise) sobre el
    downscaling espacial, porque para logos con textura fotográfica/degradados la
    cuantización colapsa el ruido en regiones planas y permite mantener resolución
    (256-384px), mientras que bajar a 128px destruye la legibilidad.

    Cada tupla: (path_precision, filter_speckle, color_precision, max_dim,
                 quantize_colors, denoise_size, mode).
    max_dim None = imagen tal cual (ya capeada a MAX_INPUT_DIM).
    quantize_colors None = sin cuantización (logos limpios entran en el 1er intento).
    mode: 'spline' (curvas) o 'polygon' (segmentos rectos).

    Antes de bajar la resolución se prueba el modo polígono a tamaño completo:
    con logos con mucho texto pesa 3-4 veces menos que las curvas, y a 512 px
    los segmentos no se notan. El logo de Desh Bourne, que con curvas no bajaba
    de 25 KB ni a 256 px, entra en 14 KB a 512 px con 16 colores.

    forced_quantize: si el usuario fija una paleta manual, se intenta primero a
    resolución completa (con fallback al resto de la escalera si no entra en 15 KB).
    """
    p = requested_precision
    s = base_speckle
    c = base_color
    s_hi = min(base_speckle + 4, 16)
    c_lo = max(base_color - 1, 4)

    ladder = [
        # 1) Limpio: un logo vectorial nítido entra aquí sin tocar nada
        (p, s,    c,    None, None, 0, 'spline'),
        # 2-3) Cuantizar color manteniendo resolución completa
        (p, s,    c,    None, 16,   3, 'spline'),
        (p, s_hi, c,    None, 12,   3, 'spline'),
        # 4-5) Polígonos a resolución completa: más compacto sin perder nitidez
        (p, s,    c,    None, 16,   3, 'polygon'),
        (p, s_hi, c,    None, 12,   3, 'polygon'),
        # 6-9) Reducir resolución gradualmente + paleta más chica (denoise fuerte).
        # Escalones finos: con el SVG compactado, muchos logos densos entran
        # aquí con 10-12 colores en vez de caer directamente a 6.
        (p, s_hi, c,    448,  12,   3, 'polygon'),
        (p, s_hi, c,    448,  10,   3, 'polygon'),
        (p, s_hi, c,    384,  10,   3, 'polygon'),
        (p, s_hi, c,    384,  8,    3, 'polygon'),
        (p, s_hi, c_lo, 320,  6,    5, 'polygon'),
        (1, 16,   4,    320,  4,    5, 'polygon'),
        (1, 16,   4,    256,  4,    5, 'polygon'),
        # 10-11) Último recurso: downscale agresivo (logos extremadamente densos)
        (1, 16,   4,    192,  4,    5, 'polygon'),
        (1, 16,   4,    128,  4,    5, 'polygon'),
    ]

    if forced_quantize:
        # La preferencia manual se prueba primero, a resolución completa
        ladder.insert(0, (p, s, c, None, forced_quantize, 3, 'spline'))

    # Deduplicar manteniendo orden
    seen = set()
    unique = []
    for attempt in ladder:
        if attempt not in seen:
            seen.add(attempt)
            unique.append(attempt)
    return unique


# En producción la web llama a /api/convert_to_gt_svg (rewrite de Hosting, así
# que es mismo origen y no necesita CORS). El cross-origin solo hace falta en
# desarrollo, donde el front en localhost llama directo a la Function. Abrirlo
# a '*' permitía que cualquier web usara el conversor como servicio gratuito, y
# vectorizar cuesta CPU.
_CONVERT_ALLOWED_ORIGINS = {
    'https://imsa.trenkit.com',
    'https://imsa-bd5b6.web.app',
    'https://imsa-bd5b6.firebaseapp.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
}


def _convert_cors_headers(req) -> dict:
    origin = (req.headers.get('Origin') or '') if req is not None else ''
    if origin in _CONVERT_ALLOWED_ORIGINS:
        return {'Access-Control-Allow-Origin': origin, 'Vary': 'Origin'}
    return {'Vary': 'Origin'}


def _json_response(payload: dict, status_code: int = 200, req=None) -> https_fn.Response:
    return https_fn.Response(
        json.dumps(payload),
        status=status_code,
        mimetype='application/json',
        headers={
            'Cache-Control': 'no-store',
            **_convert_cors_headers(req),
        },
    )


def _build_svg_payload(image_bytes: bytes, requested_precision: int, form) -> dict:
    options = DEFAULT_OPTIONS.copy()
    options['filter_speckle'] = _parse_int(form, 'filterSpeckle', options['filter_speckle'])
    options['color_precision'] = _parse_int(form, 'colorPrecision', options['color_precision'])
    options['layer_difference'] = _parse_int(form, 'layerDifference', options['layer_difference'])
    options['corner_threshold'] = _parse_int(form, 'cornerThreshold', options['corner_threshold'])
    options['length_threshold'] = _parse_float(form, 'lengthThreshold', options['length_threshold'])
    options['max_iterations'] = _parse_int(form, 'maxIterations', options['max_iterations'])
    options['splice_threshold'] = _parse_int(form, 'spliceThreshold', options['splice_threshold'])

    base_speckle = options['filter_speckle']
    base_color   = options['color_precision']

    # Paleta manual opcional (0/None = automático). Se exige un mínimo razonable de 2.
    forced_quantize = _parse_int(form, 'quantizeColors', 0)
    forced_quantize = forced_quantize if forced_quantize >= 2 else None

    # Escalera curada: prioriza cuantización de color sobre downscaling espacial
    unique_attempts = _build_attempt_ladder(base_speckle, base_color, requested_precision, forced_quantize)

    # Si ningún intento entra en 15 KB se devuelve el MÁS PEQUEÑO, no el
    # último: los intentos más agresivos no siempre pesan menos (con el logo de
    # Desh Bourne el de 128 px pesaba 227 KB y el de 256 px, 25 KB).
    best = None

    original_image = Image.open(BytesIO(image_bytes))

    for precision, speckle, color, dim, quantize_colors, denoise, mode in unique_attempts:
        if dim is not None:
            img = original_image.copy()
            img.thumbnail((dim, dim), Image.LANCZOS)
        else:
            img = original_image

        img = _preprocess_for_tracing(img, quantize_colors, denoise)

        buf = BytesIO()
        img.save(buf, format='PNG', optimize=True)

        svg_candidate = vtracer.convert_raw_image_to_svg(
            buf.getvalue(),
            img_format='png',
            colormode=options['colormode'],
            hierarchical=options['hierarchical'],
            mode=mode,
            filter_speckle=speckle,
            color_precision=color,
            layer_difference=options['layer_difference'],
            corner_threshold=options['corner_threshold'],
            length_threshold=options['length_threshold'],
            max_iterations=options['max_iterations'],
            splice_threshold=options['splice_threshold'],
            path_precision=precision,
        )
        candidate = _compact_svg(_ensure_viewbox(_minify_svg(svg_candidate)))
        size = len(candidate.encode('utf-8'))
        if best is None or size < best[0]:
            best = (size, candidate, precision, speckle, color, dim, quantize_colors, mode)
        if size <= SVG_SIZE_LIMIT_BYTES:
            break

    svg_size, svg_text, used_precision, used_speckle, used_color, used_dim, used_quantize, used_mode = best
    warning_parts = []
    if used_mode == 'polygon':
        warning_parts.append('Trazado con segmentos rectos para compactar el SVG.')
    if used_precision != requested_precision:
        warning_parts.append(f'Path precision reducida a {used_precision}.')
    if used_speckle != base_speckle:
        warning_parts.append(f'Filter speckle aumentado a {used_speckle}.')
    if used_color != base_color:
        warning_parts.append(f'Color precision reducida a {used_color}.')
    if used_quantize is not None:
        warning_parts.append(f'Colores reducidos a {used_quantize} para limpiar la textura.')
    if used_dim is not None:
        warning_parts.append(f'Imagen reducida a {used_dim}px para compactar el SVG.')
    if svg_size > SVG_SIZE_LIMIT_BYTES:
        warning_parts.append(f'El SVG supera el objetivo de 15 KB ({svg_size / 1024:.2f} KB).')

    return {
        'svg': svg_text,
        'sizeBytes': svg_size,
        'pathCount': len(re.findall(r'<path\b', svg_text, flags=re.IGNORECASE)),
        'pathPrecisionUsed': used_precision,
        'underLimit': svg_size <= SVG_SIZE_LIMIT_BYTES,
        'warning': ' '.join(warning_parts) if warning_parts else '',
    }


# max_instances acota el gasto: el endpoint es público y vectorizar es caro en
# CPU, así que sin tope una ráfaga (o alguien usándolo como servicio propio)
# puede escalar sin freno.
@https_fn.on_request(region='us-central1', timeout_sec=300, max_instances=10)
def convert_to_gt_svg(req: https_fn.Request) -> https_fn.Response:
    try:
        return _handle_request(req)
    except Exception as exc:
        # El traceback va al log del servidor, NUNCA en la respuesta: este
        # endpoint es público y sin autenticar, y el volcado revela rutas
        # internas y versiones de librerías.
        print(f'convert_to_gt_svg: excepción no controlada: {exc}\n{tb.format_exc()}')
        return _json_response(
            {'error': 'No se pudo convertir la imagen. Inténtalo de nuevo.'},
            status_code=500,
            req=req,
        )


# ─── Notificaciones de Telegram ──────────────────────────────────────────────
# El token vive como secreto del servidor (Secret Manager) y NUNCA se expone al
# cliente ni al bundle estático. El sitio (export estático) llama a /api/notify,
# que Firebase Hosting reescribe a esta función.

_TELEGRAM_API = 'https://api.telegram.org'
_DEFAULT_CHAT_ID = '49018768'   # destino no sensible; el token es lo secreto

_NOTIFY_CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
}


def _notify_json(payload: dict, status_code: int = 200) -> https_fn.Response:
    return https_fn.Response(
        json.dumps(payload),
        status=status_code,
        headers={**_NOTIFY_CORS, 'Content-Type': 'application/json'},
    )


def _send_telegram_message(text: str) -> bool:
    """Helper interno reusable por cualquier Cloud Function que declare el
    secreto TELEGRAM_BOT_TOKEN — a diferencia de `notify` (endpoint HTTP para
    el cliente), esto se llama directo desde Python, sin round-trip HTTP.
    Best-effort: nunca lanza, solo devuelve si se pudo enviar o no."""
    token = os.environ.get('TELEGRAM_BOT_TOKEN')
    chat_id = os.environ.get('TELEGRAM_CHAT_ID', _DEFAULT_CHAT_ID)
    if not token:
        return False
    payload = json.dumps({
        'chat_id': chat_id,
        'text': text,
        'parse_mode': 'HTML',
        'disable_web_page_preview': True,
    }).encode('utf-8')
    tg_req = urllib.request.Request(
        f'{_TELEGRAM_API}/bot{token}/sendMessage',
        data=payload,
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    try:
        with urllib.request.urlopen(tg_req, timeout=10) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


@https_fn.on_request(region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def notify(req: https_fn.Request) -> https_fn.Response:
    if req.method == 'OPTIONS':
        return https_fn.Response('', status=204, headers=_NOTIFY_CORS)

    if req.method != 'POST':
        return _notify_json({'ok': False, 'error': 'Method not allowed'}, 405)

    token = os.environ.get('TELEGRAM_BOT_TOKEN')
    chat_id = os.environ.get('TELEGRAM_CHAT_ID', _DEFAULT_CHAT_ID)
    if not token:
        return _notify_json({'ok': False, 'error': 'Telegram not configured'}, 500)

    body = req.get_json(silent=True) or {}
    text = body.get('text')
    if not text or not isinstance(text, str):
        return _notify_json({'ok': False, 'error': 'Missing or invalid text field'}, 400)

    payload = json.dumps({
        'chat_id': chat_id,
        'text': text,
        'parse_mode': 'HTML',
        'disable_web_page_preview': True,
    }).encode('utf-8')

    tg_req = urllib.request.Request(
        f'{_TELEGRAM_API}/bot{token}/sendMessage',
        data=payload,
        headers={'Content-Type': 'application/json'},
        method='POST',
    )
    try:
        with urllib.request.urlopen(tg_req, timeout=10) as resp:
            ok = 200 <= resp.status < 300
        return _notify_json({'ok': ok}, 200 if ok else 502)
    except urllib.error.HTTPError as exc:
        # Telegram respondió con un error (p.ej. 400 "chat not found", 401 token inválido)
        try:
            detail = json.loads(exc.read().decode('utf-8')).get('description', str(exc))
        except Exception:
            detail = str(exc)
        return _notify_json({'ok': False, 'error': f'Telegram: {detail}'}, 502)
    except urllib.error.URLError:
        return _notify_json({'ok': False, 'error': 'Failed to reach Telegram'}, 502)


def _handle_request(req: https_fn.Request) -> https_fn.Response:
    if req.method == 'OPTIONS':
        return https_fn.Response('', status=204, headers={
            **_convert_cors_headers(req),
            'Access-Control-Allow-Methods': 'POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type',
        })

    # Los mensajes de error los lee un piloto en la web, así que van en
    # español: antes se mezclaban con los del cliente, que ya lo estaban.
    if req.method != 'POST':
        return _json_response({'error': 'Método no permitido.'}, status_code=405, req=req)

    uploaded_file = req.files.get('file')
    if uploaded_file is None:
        return _json_response({'error': 'No se recibió ningún archivo.'}, status_code=400, req=req)

    file_bytes = uploaded_file.read()
    if not file_bytes:
        return _json_response({'error': 'El archivo está vacío.'}, status_code=400, req=req)

    if len(file_bytes) > MAX_UPLOAD_BYTES:
        return _json_response(
            {'error': f'El archivo supera el límite de {MAX_UPLOAD_BYTES // (1024 * 1024)} MB.'},
            status_code=413,
            req=req,
        )

    try:
        image = Image.open(BytesIO(file_bytes))
        image.load()
    except UnidentifiedImageError:
        return _json_response(
            {'error': 'El archivo no es una imagen válida. Prueba a exportarlo de nuevo como PNG.'},
            status_code=400,
            req=req,
        )

    if image.mode != 'RGBA':
        image = image.convert('RGBA')

    # Recortar bordes transparentes (según canal alfa): mejora encuadre,
    # reduce paths innecesarios y centra el viewBox en el logo real.
    alpha_bbox = image.getchannel('A').getbbox()
    if alpha_bbox:
        image = image.crop(alpha_bbox)

    # Capear dimensión de entrada — GT7 no aprovecha detalle > MAX_INPUT_DIM
    # y procesar a tamaño completo dispara el tiempo de vectorización.
    if max(image.width, image.height) > MAX_INPUT_DIM:
        image.thumbnail((MAX_INPUT_DIM, MAX_INPUT_DIM), Image.LANCZOS)

    normalized_png = BytesIO()
    image.save(normalized_png, format='PNG', optimize=True)

    requested_precision = _parse_int(req.form, 'pathPrecision', DEFAULT_OPTIONS['path_precision'])

    try:
        payload = _build_svg_payload(normalized_png.getvalue(), requested_precision, req.form)
    except Exception as exc:
        print(f'convert_to_gt_svg: fallo vectorizando: {exc}\n{tb.format_exc()}')
        return _json_response(
            {'error': 'No se pudo vectorizar la imagen. Prueba con un PNG más simple o con menos colores.'},
            status_code=500,
            req=req,
        )

    payload.update({
        'width': image.width,
        'height': image.height,
        'message': 'SVG listo',
    })

    return _json_response(payload, req=req)


# ─── Gestión de roles (Custom Claims) — Fase 0/2, org-scoped ────────────────
# Reemplaza ADMIN_EMAILS hardcodeado en el cliente. La única forma de otorgar
# o revocar un rol por-organización es esta función (Admin SDK), nunca el
# cliente directamente contra Firestore/Auth.
#
# Claims: { platformOwner?: true, orgs?: { [orgId]: role } }
# role ∈ 'organizador' | 'director_liga' | 'comisario'. Jerarquía:
# organizador > director_liga > comisario (un rol superior implica los
# permisos de los inferiores dentro de su misma organización).
#
# Ver: Notas/Proyectos/GT7 Championships/ADR/ADR-003-roles-permisos.md
#      Notas/Proyectos/GT7 Championships/ADR/ADR-006-diferir-claims-por-organizacion.md

_ROLE_CORS = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
}

_VALID_ROLES = {'organizador', 'director_liga', 'comisario'}
_ROLE_RANK = {'comisario': 1, 'director_liga': 2, 'organizador': 3}
_MIN_RANK_TO_MANAGE_ROLES = _ROLE_RANK['director_liga']  # director_liga+ puede gestionar roles de su org


def _role_json(payload: dict, status_code: int = 200) -> https_fn.Response:
    return https_fn.Response(
        json.dumps(payload),
        status=status_code,
        headers={**_ROLE_CORS, 'Content-Type': 'application/json'},
    )


@https_fn.on_request(region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def manage_user_role(req: https_fn.Request) -> https_fn.Response:
    if req.method == 'OPTIONS':
        return https_fn.Response('', status=204, headers=_ROLE_CORS)

    if req.method != 'POST':
        return _role_json({'ok': False, 'error': 'Method not allowed'}, 405)

    # ── Verificar que quien llama está autenticado ──
    auth_header = req.headers.get('Authorization', '')
    if not auth_header.startswith('Bearer '):
        return _role_json({'ok': False, 'error': 'Falta token de autorización'}, 401)

    id_token = auth_header.split(' ', 1)[1]
    try:
        caller_claims = fb_auth.verify_id_token(id_token)
    except Exception:
        return _role_json({'ok': False, 'error': 'Token inválido o expirado'}, 401)

    # ── Validar body ──
    body = req.get_json(silent=True) or {}
    target_email = (body.get('targetEmail') or '').strip().lower()
    org_id = (body.get('orgId') or '').strip()
    role = body.get('role')  # 'organizador' | 'director_liga' | 'comisario' | None (limpiar)
    display_name = (body.get('displayName') or '').strip()

    if not target_email or '@' not in target_email:
        return _role_json({'ok': False, 'error': 'Email inválido'}, 400)
    if not org_id:
        return _role_json({'ok': False, 'error': 'Falta orgId'}, 400)
    if role is not None and role not in _VALID_ROLES:
        return _role_json({'ok': False, 'error': f'Rol inválido: {role}'}, 400)

    # ── Verificar que quien llama puede gestionar roles de ESTA organización ──
    caller_org_role = (caller_claims.get('orgs') or {}).get(org_id)
    caller_rank = _ROLE_RANK.get(caller_org_role, 0)
    if not caller_claims.get('platformOwner') and caller_rank < _MIN_RANK_TO_MANAGE_ROLES:
        return _role_json({'ok': False, 'error': 'Requiere rol de Director de liga u Organizador en esta organización'}, 403)

    # ── Buscar el usuario en Firebase Auth, o crearlo si se le está
    # asignando un rol por primera vez (antes esto se rechazaba pidiendo que
    # el usuario ya hubiera iniciado sesión — ahora se crea la cuenta con una
    # contraseña aleatoria que nunca se expone, y el cliente le manda un
    # correo de restablecimiento para que la defina él mismo en su primer
    # acceso, ver src/app/usersAdmin/page.js). Al limpiar un rol (role=None)
    # sobre un email inexistente no tiene sentido crear la cuenta.
    created = False
    try:
        target_user = fb_auth.get_user_by_email(target_email)
    except fb_auth.UserNotFoundError:
        if not role:
            return _role_json({'ok': False, 'error': 'No existe una cuenta con ese email'}, 404)
        random_password = secrets.token_urlsafe(24)
        target_user = fb_auth.create_user(email=target_email, password=random_password, email_verified=False)
        created = True

    # ── Asignar o limpiar el rol dentro del mapa orgs, preservando el resto ──
    existing_claims = target_user.custom_claims or {}
    existing_orgs = dict(existing_claims.get('orgs') or {})
    if role:
        existing_orgs[org_id] = role
    else:
        existing_orgs.pop(org_id, None)

    new_claims = {**existing_claims, 'orgs': existing_orgs}
    fb_auth.set_custom_user_claims(target_user.uid, new_claims)

    # ── Espejo en Firestore para la UI de /usersAdmin (Admin SDK, bypassa rules) ──
    db = fb_firestore.client()
    doc_ref = db.collection('memberships').document(f'{target_user.uid}_{org_id}')
    if role:
        doc_ref.set({
            'uid': target_user.uid,
            'email': target_email,
            'orgId': org_id,
            'role': role,
            'displayName': display_name,
            'updatedAt': fb_firestore.SERVER_TIMESTAMP,
        }, merge=True)
    else:
        doc_ref.delete()

    if created:
        org_snap = db.collection('organizations').document(org_id).get()
        org_name = org_snap.to_dict().get('name', org_id) if org_snap.exists else org_id
        role_labels = {'organizador': 'Organizador', 'director_liga': 'Director de liga', 'comisario': 'Comisario'}
        _send_telegram_message(
            f'👤 <b>Cuenta nueva creada</b>\n'
            f'🏢 {org_name}\n'
            f'✉️ {target_email}\n'
            f'🔖 Rol: {role_labels.get(role, role)}\n'
            f'📧 Se le envió un correo para definir su contraseña.'
        )

    return _role_json({'ok': True, 'created': created})


# ══════════════════════════════════════════════════════════════════════════
# Límites de plan — modelo de lotes prepagados (ADR-007, reemplaza la
# suscripción recurrente).
#
# Cada organización tiene un saldo `championshipCredits`: se descuenta 1 al
# crear un campeonato o evento, hasta llegar a 0 (ahí `firestore.rules`
# deniega nuevas creaciones — `canCreateInOrg`). El plan Free arranca con 1
# crédito (su prueba única); los planes de pago recargan el saldo al comprar
# un lote (webhook de Paddle, aún no implementado — hasta entonces, el
# Administrador de Plataforma puede otorgar créditos manualmente desde
# /organizacionesAdmin). El cliente no puede tocar `championshipCredits`
# directamente (firestore.rules solo permite platformOwner) — el descuento
# lo hace esta Cloud Function con Admin SDK, al detectar la creación.
# ══════════════════════════════════════════════════════════════════════════

def _consume_championship_credit_if_needed(org_id: str | None) -> None:
    if not org_id:
        return
    db = fb_firestore.client()
    org_ref = db.collection('organizations').document(org_id)
    org_snap = org_ref.get()
    if not org_snap.exists:
        return
    org = org_snap.to_dict() or {}
    if org.get('billingExempt'):
        return
    if org.get('championshipCredits', 0) > 0:
        org_ref.update({
            'championshipCredits': fb_firestore.Increment(-1),
            'updatedAt': fb_firestore.SERVER_TIMESTAMP,
        })


@firestore_fn.on_document_created(document='championships/{champId}')
def on_championship_created(event: firestore_fn.Event) -> None:
    data = event.data.to_dict() if event.data else {}
    _consume_championship_credit_if_needed(data.get('orgId'))


@firestore_fn.on_document_created(document='events/{eventId}')
def on_event_created(event: firestore_fn.Event) -> None:
    data = event.data.to_dict() if event.data else {}
    _consume_championship_credit_if_needed(data.get('orgId'))


# `events/{eventId}.participantsCount` es un contador cacheado, mantenido
# aquí (Admin SDK) para que firestore.rules pueda topar el límite de pilotos
# del plan al momento de la inscripción pública sin necesitar una query de
# conteo (no soportada en el lenguaje de las security rules).
@firestore_fn.on_document_created(document='events/{eventId}/participants/{participantId}')
def on_event_participant_created(event: firestore_fn.Event) -> None:
    event_id = event.params['eventId']
    db = fb_firestore.client()
    db.collection('events').document(event_id).update({
        'participantsCount': fb_firestore.Increment(1),
    })


@firestore_fn.on_document_deleted(document='events/{eventId}/participants/{participantId}')
def on_event_participant_deleted(event: firestore_fn.Event) -> None:
    event_id = event.params['eventId']
    db = fb_firestore.client()
    db.collection('events').document(event_id).update({
        'participantsCount': fb_firestore.Increment(-1),
    })


# ══════════════════════════════════════════════════════════════════════════
# Alta de organización self-service (Fase 4 — sin esto, la única forma de
# crear una organización era un script manual; bloqueante para vender la
# plataforma a un cliente real).
#
# firestore.rules NO permite al cliente crear organizations/{orgId}
# directamente (create exige platformOwner u organizador de ESA org, que
# todavía no existe) — es intencional: la creación pasa exclusivamente por
# esta Cloud Function (Admin SDK), que además de escribir el documento
# asigna el custom claim `orgs.{slug} = 'organizador'` al creador, algo que
# el cliente nunca puede hacer por sí mismo.
# ══════════════════════════════════════════════════════════════════════════

_RESERVED_SLUGS = {
    'l', 'api', 'championships', 'championshipsadmin', 'equipamiento',
    'events', 'eventsadmin', 'login', 'pilots', 'reglamento', 'teamsadmin',
    'tools', 'tracksadmin', 'usersadmin', 'admin', 'www', 'app', 'signup',
    'equipamientoadmin', 'organizacionesadmin', 'organizacionadmin',
    'facturacion',
}

_SLUG_RE = re.compile(r'^[a-z0-9-]+$')

# `maxActiveChampionshipsOrEvents` ya no aplica (modelo de lotes prepagados,
# ADR-007): cuántos campeonatos/eventos puede crear una org lo determina su
# saldo `championshipCredits`, no un tope fijo por plan. Estos límites solo
# cubren lo que sí sigue dependiendo del tier (pilotos, administradores).
#
# Fuente única: planLimits.json (junto a este archivo, se despliega con la
# función) — también lo importa src/app/services/firebaseService.js para el
# otorgamiento manual de planes. Antes vivían duplicados a mano en Python y
# JS con solo un comentario pidiendo mantenerlos en sync.
with open(os.path.join(os.path.dirname(__file__), 'planLimits.json')) as _plan_limits_file:
    _PLAN_LIMITS = json.load(_plan_limits_file)

_FREE_PLAN_LIMITS = _PLAN_LIMITS['free']
_STARTER_PLAN_LIMITS = _PLAN_LIMITS['starter']
_PRO_PLAN_LIMITS = _PLAN_LIMITS['pro']
_PRO_IA_PLAN_LIMITS = _PLAN_LIMITS['pro_ia']

# ══════════════════════════════════════════════════════════════════════════
# Catálogo de precios de Paddle → qué desbloquea cada uno.
#
# Los `price_id` son públicos (no son secretos, van también en el frontend
# como NEXT_PUBLIC_PADDLE_PRICE_ID_*), así que viven hardcodeados aquí igual
# que el resto de constantes de negocio del archivo. Creados en Paddle LIVE
# (producción, no sandbox) el 2026-07-24 vía API — 3 precios "Recurring"
# (planes mensuales) + 3 "One-time" (lotes de créditos), todos en EUR.
#
# _PADDLE_PRICE_PLANS: precios recurrentes → (plan, límites, incluye IA)
_PADDLE_PRICE_PLANS = {
    'pri_01kyarfmr6whk90ts5cfqfmr2j': ('starter', _STARTER_PLAN_LIMITS, False),
    'pri_01kyarfnbfhwjp4x4zcvnefnf1': ('pro', _PRO_PLAN_LIMITS, False),
    'pri_01kyarfnyt8tgqdm2ym7yg0c28': ('pro_ia', _PRO_IA_PLAN_LIMITS, True),
}

# _PADDLE_PRICE_CREDITS: precios de pago único → créditos de campeonatos/eventos
_PADDLE_PRICE_CREDITS = {
    'pri_01kyarf59chkh2bawqd6hm62ze': 1,
    'pri_01kyarf5wxwys80vkb1n5m7fbq': 5,
    'pri_01kyarf6gyp1bt7d9td4bhss3j': 10,
}

# Los price_id de Sandbox se quitaron el 2026-09-21: con la web cobrando en
# Live, una compra de Sandbox (dinero de prueba) con firma válida podía subir
# de plan o dar créditos a una organización real.

# Tope de sugerencias de IA por organización/mes en plan 'pro_ia' — acota el
# coste variable de Gemini incluso dentro de un plan de pago (ver §9.4 de
# docs/PLAN_MONETIZACION.md). Ajustable a futuro por `org.limits.maxAiSuggestionsPerMonth`.
_AI_MONTHLY_CAP_DEFAULT = 80


def _validate_org_slug(slug: str) -> str | None:
    """Devuelve un mensaje de error, o None si el slug es válido."""
    if not slug or len(slug) < 3 or len(slug) > 40:
        return 'El slug debe tener entre 3 y 40 caracteres'
    if not _SLUG_RE.match(slug):
        return 'El slug solo puede tener minúsculas, números y guiones'
    if slug.startswith('-') or slug.endswith('-'):
        return 'El slug no puede empezar ni terminar con guion'
    if slug in _RESERVED_SLUGS:
        return f'"{slug}" es una palabra reservada'
    return None


@https_fn.on_request(region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def create_organization(req: https_fn.Request) -> https_fn.Response:
    if req.method == 'OPTIONS':
        return https_fn.Response('', status=204, headers=_ROLE_CORS)

    if req.method != 'POST':
        return _role_json({'ok': False, 'error': 'Method not allowed'}, 405)

    auth_header = req.headers.get('Authorization', '')
    if not auth_header.startswith('Bearer '):
        return _role_json({'ok': False, 'error': 'Falta token de autorización'}, 401)

    id_token = auth_header.split(' ', 1)[1]
    try:
        caller_claims = fb_auth.verify_id_token(id_token)
    except Exception:
        return _role_json({'ok': False, 'error': 'Token inválido o expirado'}, 401)

    uid = caller_claims['uid']
    body = req.get_json(silent=True) or {}
    name = (body.get('name') or '').strip()
    slug = (body.get('slug') or '').strip().lower()

    if not name:
        return _role_json({'ok': False, 'error': 'El nombre de la organización es obligatorio'}, 400)

    slug_error = _validate_org_slug(slug)
    if slug_error:
        return _role_json({'ok': False, 'error': slug_error}, 400)

    db = fb_firestore.client()
    org_ref = db.collection('organizations').document(slug)
    membership_ref = db.collection('memberships').document(f'{uid}_{slug}')

    # Transacción: la comprobación de slug único y de "una sola organización
    # por usuario" tiene que ser atómica con la escritura, si no dos
    # requests casi simultáneas (doble click, reintento de red) podrían
    # pasar ambos el check-then-write y uno pisar silenciosamente al otro.
    transaction = db.transaction()

    @fb_firestore.transactional
    def _create_org_tx(transaction):
        existing_owned = list(
            db.collection('organizations').where('ownerUid', '==', uid).limit(1).stream(transaction=transaction)
        )
        if existing_owned:
            raise ValueError('ALREADY_OWNS_ORG')

        if org_ref.get(transaction=transaction).exists:
            raise ValueError('SLUG_TAKEN')

        transaction.set(org_ref, {
            'name': name,
            'slug': slug,
            'plan': 'free',
            'status': 'active',
            'championshipCredits': 1,  # prueba única — 1 campeonato o evento
            'billingExempt': False,
            'ownerUid': uid,
            'branding': {'logoUrl': None, 'colorPrimary': None, 'colorSecondary': None},
            'limits': _FREE_PLAN_LIMITS,
            'createdAt': fb_firestore.SERVER_TIMESTAMP,
            'updatedAt': fb_firestore.SERVER_TIMESTAMP,
        })
        transaction.set(membership_ref, {
            'uid': uid,
            'email': (caller_claims.get('email') or '').lower(),
            'orgId': slug,
            'role': 'organizador',
            'displayName': name,
            'updatedAt': fb_firestore.SERVER_TIMESTAMP,
        })

    try:
        _create_org_tx(transaction)
    except ValueError as err:
        if str(err) == 'ALREADY_OWNS_ORG':
            return _role_json({'ok': False, 'error': 'Ya tienes una organización creada con esta cuenta'}, 409)
        if str(err) == 'SLUG_TAKEN':
            return _role_json({'ok': False, 'error': 'Ese slug ya está en uso, prueba con otro'}, 409)
        raise

    # ── Otorgar 'organizador' de la organización recién creada ──
    # (Firebase Auth, no Firestore — no puede formar parte de la transacción
    # de arriba, pero va después de que esta ya confirmó ser la única
    # escritora del slug/uid, así que no hay condición de carrera real aquí.)
    target_user = fb_auth.get_user(uid)
    existing_claims = target_user.custom_claims or {}
    existing_orgs = dict(existing_claims.get('orgs') or {})
    existing_orgs[slug] = 'organizador'
    fb_auth.set_custom_user_claims(uid, {**existing_claims, 'orgs': existing_orgs})

    _send_telegram_message(
        f'🆕 <b>Nueva organización creada</b>\n'
        f'🏢 {name} (<code>{slug}</code>)\n'
        f'✉️ {(caller_claims.get("email") or "").lower()}\n'
        f'🔗 trenkit.com/l/{slug}\n'
        f'💳 Plan: Free (prueba única)'
    )

    return _role_json({'ok': True, 'orgId': slug})


# ══════════════════════════════════════════════════════════════════════════
# Billing — Paddle (Merchant of Record, ADR-005) webhook.
#
# Fuente de verdad de la suscripción: el webhook de Paddle, nunca el cliente
# (el checkout en sí ocurre client-side vía Paddle.js — ver src/app/
# facturacion/page.js — pero solo este webhook, con el body firmado por
# Paddle y verificado con PADDLE_WEBHOOK_SECRET, puede promover una
# organización a plan 'pro'). El checkout pasa `customData: { orgId }` para
# que este webhook sepa a qué organización aplicar el cambio.
#
# PADDLE_WEBHOOK_SECRET vive en Secret Manager (mismo patrón que
# TELEGRAM_BOT_TOKEN) — configurar con:
#   firebase functions:secrets:set PADDLE_WEBHOOK_SECRET
# (ejecutar en tu propia terminal; el valor nunca debe pegarse en el chat).
# ══════════════════════════════════════════════════════════════════════════

_PADDLE_MAX_SIGNATURE_AGE_SECONDS = 300  # 5 min — evita repetir un payload capturado/filtrado


def _verify_paddle_signature(signature_header: str, raw_body: bytes, secret: str) -> bool:
    if not signature_header or not secret:
        return False
    try:
        parts = dict(p.split('=', 1) for p in signature_header.split(';') if '=' in p)
    except ValueError:
        return False
    ts = parts.get('ts')
    h1 = parts.get('h1')
    if not ts or not h1:
        return False
    try:
        age = abs(time.time() - int(ts))
    except ValueError:
        return False
    if age > _PADDLE_MAX_SIGNATURE_AGE_SECONDS:
        return False
    signed_payload = f'{ts}:'.encode('utf-8') + raw_body
    computed = hmac.new(secret.encode('utf-8'), signed_payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(computed, h1)


@https_fn.on_request(
    region='us-central1',
    secrets=['PADDLE_WEBHOOK_SECRET', 'TELEGRAM_BOT_TOKEN'],
)
def paddle_webhook(req: https_fn.Request) -> https_fn.Response:
    if req.method != 'POST':
        return https_fn.Response('Method not allowed', status=405)

    # Solo se aceptan eventos de Paddle Live. El secreto de Sandbox se dejó
    # de aceptar el 2026-09-21: para volver a probar en Sandbox, hacerlo con
    # un despliegue aparte, nunca contra las organizaciones reales.
    raw_body = req.get_data()
    signature_header = req.headers.get('Paddle-Signature', '')
    live_secret = os.environ.get('PADDLE_WEBHOOK_SECRET', '')
    if not live_secret or not _verify_paddle_signature(signature_header, raw_body, live_secret):
        return https_fn.Response('Invalid signature', status=401)

    payload = req.get_json(silent=True) or {}
    event_type = payload.get('event_type', '')
    data = payload.get('data') or {}
    org_id = (data.get('custom_data') or {}).get('orgId')

    # Log de diagnóstico: qué evento llegó y si trae orgId — visible en
    # Cloud Logging (gcloud logging read ... service_name="paddle-webhook").
    print(f'paddle_webhook: event_type={event_type!r} orgId={org_id!r} custom_data={data.get("custom_data")!r}')

    if not org_id:
        # Evento de Paddle sin orgId asociado (no debería pasar si el
        # checkout siempre manda customData) — no es un error, solo no hay
        # nada que actualizar.
        return https_fn.Response('ok', status=200)

    db = fb_firestore.client()
    org_ref = db.collection('organizations').document(org_id)
    org_snap = org_ref.get()

    if not org_snap.exists:
        # orgId del checkout no corresponde a ninguna organización real (org
        # borrada, dato corrupto, o un customData desactualizado) — no crear
        # un documento a medias, solo registrar y devolver 200 para que
        # Paddle no reintente indefinidamente un evento que nunca va a poder
        # aplicarse.
        print(f'paddle_webhook: orgId "{org_id}" no existe, evento {event_type} ignorado')
        return https_fn.Response('ok', status=200)

    org_name = org_snap.to_dict().get('name', org_id)

    if event_type in ('subscription.created', 'subscription.updated', 'subscription.activated', 'subscription.resumed'):
        # Un item de la suscripción trae el price.id que compró — se resuelve
        # contra el catálogo para saber qué plan/límites/IA corresponde.
        items = data.get('items') or []
        price_id = next((it.get('price', {}).get('id') for it in items if it.get('price')), None)
        price_match = _PADDLE_PRICE_PLANS.get(price_id)

        if price_match is None:
            # price.id desconocido (precio rotado, typo en el catálogo, o un
            # tipo de precio nuevo aún no añadido) — NO se toca plan/limits/
            # aiEnabled. Este evento dispara en cada renovación, así que
            # "caer" a un plan por defecto sobrescribiría silenciosamente el
            # plan real de la organización (ej. degradar un pro_ia pagado a
            # pro sin avisar). Se registra y se alerta para revisión manual.
            print(f'paddle_webhook: price_id desconocido {price_id!r} en {event_type} para org "{org_id}" — no se actualiza el plan')
            _send_telegram_message(
                f'⚠️ <b>price_id desconocido en webhook de Paddle</b>\n'
                f'🏢 {org_name}\n'
                f'🔖 price_id: {price_id or "—"}\n'
                f'👉 El plan de la organización NO se actualizó — revisar _PADDLE_PRICE_PLANS.'
            )
            return https_fn.Response('ok', status=200)

        plan, plan_limits, ai_enabled = price_match

        billing_period = data.get('current_billing_period') or {}
        billing_cycle = data.get('billing_cycle') or {}
        prev = org_snap.to_dict()
        was_same_plan_already = prev.get('plan') == plan

        # Si la organización ya compró algún lote de créditos alguna vez
        # (creditsPurchased), el límite de pilotos queda eliminado
        # permanentemente — no se reintroduce al cambiar de plan mensual.
        limits = dict(plan_limits)
        if prev.get('creditsPurchased'):
            limits.pop('maxDrivers', None)

        org_ref.set({
            'plan': plan,
            'status': 'active',
            'limits': limits,
            'aiEnabled': ai_enabled,
            'subscription': {
                'provider': 'paddle',
                'externalId': data.get('id'),
                'priceId': price_id,
                'currentPeriodEnd': billing_period.get('ends_at'),
                'cycle': billing_cycle.get('interval'),
            },
            'updatedAt': fb_firestore.SERVER_TIMESTAMP,
        }, merge=True)
        if not was_same_plan_already:
            _send_telegram_message(
                f'💳 <b>Organización actualizada a {plan}</b> 🎉\n'
                f'🏢 {org_name}\n'
                f'📅 Próxima renovación: {billing_period.get("ends_at", "—")}\n'
                f'🔁 Ciclo: {billing_cycle.get("interval", "—")}'
            )
    elif event_type in ('subscription.canceled', 'subscription.paused'):
        # No se revierten los límites automáticamente (evita cortar en
        # caliente antes de fin de periodo ya pagado) — solo se marca el
        # estado para que el Administrador de Plataforma revise el caso.
        org_ref.set({
            'status': 'canceled',
            'updatedAt': fb_firestore.SERVER_TIMESTAMP,
        }, merge=True)
        _send_telegram_message(
            f'⚠️ <b>Suscripción {"cancelada" if event_type == "subscription.canceled" else "pausada"}</b>\n'
            f'🏢 {org_name}\n'
            f'👉 Revisar manualmente si corresponde revertir a plan Free.'
        )
    elif event_type in ('transaction.completed', 'transaction.paid'):
        # Compra de un lote de créditos (pago único, no una suscripción) —
        # suma championshipCredits según el price.id comprado. Un mismo
        # transaction_id puede llegar más de una vez (reintentos de Paddle),
        # así que se registra en `paddleProcessedTransactions/{id}` y se
        # ignora si ya se procesó, para no duplicar el abono.
        transaction_id = data.get('id')
        items = data.get('items') or []

        def _item_quantity(it):
            # `or 1` trataría una quantity explícita de 0 igual que una
            # ausente (0 or 1 == 1) — se distingue None (ausente, default 1)
            # de un 0 real (línea ajustada/con descuento total, cuenta como 0).
            quantity = it.get('quantity')
            return 1 if quantity is None else int(quantity)

        total_credits = sum(
            _PADDLE_PRICE_CREDITS.get(it.get('price', {}).get('id'), 0) * _item_quantity(it)
            for it in items if it.get('price')
        )
        if total_credits > 0 and transaction_id:
            processed_ref = db.collection('paddleProcessedTransactions').document(transaction_id)

            @fb_firestore.transactional
            def _grant_credits_tx(transaction):
                if processed_ref.get(transaction=transaction).exists:
                    return False
                transaction.set(processed_ref, {
                    'orgId': org_id,
                    'credits': total_credits,
                    'processedAt': fb_firestore.SERVER_TIMESTAMP,
                })
                # Comprar un lote elimina el límite de pilotos permanentemente
                # (a diferencia de los créditos, esto no se revierte al gastar
                # los créditos ni al cambiar de plan mensual — ver el chequeo
                # de `creditsPurchased` en el handler de subscription.* más
                # arriba). No aplica al crédito de prueba inicial del plan
                # Free (ese se otorga en create_organization, no aquí).
                transaction.update(org_ref, {
                    'championshipCredits': fb_firestore.Increment(total_credits),
                    'creditsPurchased': True,
                    'limits.maxDrivers': fb_firestore.DELETE_FIELD,
                    'updatedAt': fb_firestore.SERVER_TIMESTAMP,
                })
                return True

            granted = _grant_credits_tx(db.transaction())
            if granted:
                _send_telegram_message(
                    f'💳 <b>Lote de créditos comprado</b> 🎉\n'
                    f'🏢 {org_name}\n'
                    f'➕ {total_credits} campeonatos/eventos\n'
                    f'♾️ Límite de pilotos eliminado'
                )

    return https_fn.Response('ok', status=200)


# ══════════════════════════════════════════════════════════════════════════
# Sugerencia de resolución de reclamaciones — Gemini (analiza el video de
# evidencia por URL, sin descargarlo).
#
# Es una AYUDA, no un fallo automático: el comisario sigue siendo quien
# decide. Solo puede analizar evidencia de YouTube — Gemini soporta pasar
# una URL de YouTube directamente en el request (fileData.fileUri), sin
# necesidad de descargar/subir el video. Otros orígenes (Twitch, TikTok,
# etc., que sí aparecen en reclamaciones reales) se listan como omitidos.
#
# GEMINI_API_KEY vive en Secret Manager (mismo patrón que TELEGRAM_BOT_TOKEN
# y PADDLE_WEBHOOK_SECRET):
#   firebase functions:secrets:set GEMINI_API_KEY
# (ejecutar en tu propia terminal; el valor nunca debe pegarse en el chat).
# ══════════════════════════════════════════════════════════════════════════

_GEMINI_MODEL = 'gemini-3.6-flash'


def _is_youtube_url(url: str) -> bool:
    return 'youtube.com' in url or 'youtu.be' in url


def _sin_referencias(texto) -> str:
    """Quita las referencias internas a precedentes ([P5], [P1, P2]) que se
    le escapen a Gemini en el texto que se publica."""
    ref = r'[\[(]P\d+(?:\s*(?:,|y|-)\s*P?\d+)*[\])]'
    texto = str(texto or '')
    # «Conforme al precedente [P5], se aplica…» → «Se aplica…»
    texto = re.sub(rf'(^|[.!?]\s+)(?:Conforme|De acuerdo|En línea|Siguiendo|Según)[^.,;\[(]*precedentes?\s*{ref}(?:\s*(?:,|y)\s*{ref})*\s*,\s*(\w)',
                   lambda m: m.group(1) + m.group(2).upper(), texto)
    texto = re.sub(rf'\s*{ref}', '', texto)
    return texto.strip()


def _youtube_accesible(url: str) -> bool:
    """False si YouTube dice que el video es privado o no existe (oEmbed
    responde 401/403/404). Ante cualquier otro fallo se da por bueno y que
    decida Gemini."""
    import urllib.parse
    # Con el enlace corto (youtu.be) oEmbed responde 200 aunque el video sea
    # privado: se comprueba siempre con la forma watch?v=.
    m = re.search(r'(?:youtu\.be/|[?&]v=|/shorts/|/live/|/embed/)([A-Za-z0-9_-]{11})', url)
    if m:
        url = f'https://www.youtube.com/watch?v={m.group(1)}'
    try:
        q = urllib.parse.urlencode({'url': url, 'format': 'json'})
        with urllib.request.urlopen(f'https://www.youtube.com/oembed?{q}', timeout=10):
            return True
    except urllib.error.HTTPError as e:
        return e.code not in (401, 403, 404)
    except Exception:
        return True


def _devolver_uso_ia(db, org_ref, mes: str) -> None:
    """Devuelve la sugerencia al cupo mensual cuando Gemini falla."""
    @fb_firestore.transactional
    def _restar(transaction):
        usage = (org_ref.get(transaction=transaction).to_dict() or {}).get('aiUsage') or {}
        if usage.get('month') == mes and usage.get('count', 0) > 0:
            transaction.set(org_ref, {'aiUsage': {'month': mes, 'count': usage['count'] - 1}}, merge=True)
    try:
        _restar(db.transaction())
    except Exception:
        pass


# Sin este contexto Gemini juzgaba con un criterio genérico de sim racing y
# sugería una severidad «leve/moderada/grave» que no correspondía a ninguna
# sanción del campeonato. Los topes acotan el coste por llamada: el
# reglamento del campeonato admite hasta 100 KB y el de la organización ronda
# los 20 KB en texto.
_CTX_REGLAMENTO_CAMPEONATO_MAX = 30_000
_CTX_REGLAMENTO_ORG_MAX = 30_000
_CTX_HISTORIAL_MAX = 15
_CTX_PRECEDENTES_MAX = 8          # resoluciones anteriores que se pasan como precedente
_CTX_PRECEDENTE_TEXTO_MAX = 320   # caracteres de hechos/resolución por precedente
_CTX_CRITERIO_MAX = 4_000

# Ajustes de sala que cambian la valoración de un incidente (p. ej. si el
# juego ya penalizó un atajo, o si los fantasmas estaban activos).
_SALA_RELEVANTE = {
    'penaltyShortcut': 'Penalización por tomar atajos',
    'shortcutPenalty': 'Penalización por tomar atajos',
    'penaltyWall': 'Penalización por choque contra muros',
    'penaltyCarCollision': 'Penalización por choque con autos',
    'penaltyPitLine': 'Penalización por cruzar la línea de boxes',
    'ghostCar': 'Fantasmas durante la carrera',
    'flagRules': 'Reglas de banderas',
    'mechanicalDamage': 'Daño mecánico',
    'damage': 'Daño mecánico',
    'visibleDamage': 'Daños visibles',
    'startType': 'Tipo de salida',
}


def _html_a_texto(html_text: str) -> str:
    import html as _html
    t = re.sub(r'<\s*(br|/p|/li|/h3|/h4)\s*/?>', '\n', html_text or '', flags=re.I)
    t = re.sub(r'<li[^>]*>', '- ', t, flags=re.I)
    t = re.sub(r'<[^>]+>', '', t)
    t = _html.unescape(t)
    return re.sub(r'\n{3,}', '\n\n', t).strip()


def _recortar_contexto(texto: str, maximo: int) -> tuple[str, bool]:
    if len(texto) <= maximo:
        return texto, False
    return texto[:maximo] + '\n[… reglamento recortado por longitud …]', True


def _reglamento_org_a_texto(reglamento: dict) -> str:
    lineas = []
    for i, sec in enumerate((reglamento or {}).get('sections') or [], start=1):
        lineas.append(f'## {i}. {sec.get("title") or ""}')
        for j, bloque in enumerate(sec.get('content') or [], start=1):
            if bloque.get('subtitle'):
                lineas.append(f'### {i}.{j} {bloque["subtitle"]}')
            for k, item in enumerate(bloque.get('items') or [], start=1):
                texto = item if isinstance(item, str) else json.dumps(item, ensure_ascii=False)
                lineas.append(f'{i}.{j}.{k} {texto}')
            # Tablas (sanciones, definiciones): antes no llegaban a la IA
            cabeceras = bloque.get('headers') or []
            for fila in bloque.get('rows') or []:
                celdas = fila.get('cells') if isinstance(fila, dict) else fila
                if not celdas:
                    continue
                pares = [f'{cabeceras[n]}: {c}' if n < len(cabeceras) and n > 0 else str(c) for n, c in enumerate(celdas)]
                lineas.append(f'{i}.{j} · ' + ' | '.join(pares))
    return '\n'.join(lineas).strip()


def _contexto_reclamacion(db, champ_ref, champ: dict, org: dict, claim: dict, accused_names: list[str]) -> tuple[list[str], dict]:
    """Líneas de contexto normativo para el prompt y un resumen de qué se usó
    (se devuelve al comisario para que sepa en qué se basa la sugerencia)."""
    lineas: list[str] = []
    usado = {'reglamentoCampeonato': False, 'reglamentoOrganizacion': False,
             'sanciones': 0, 'historial': {}, 'salaCarrera': False, 'recortado': False}

    reg_champ = champ.get('regulations') or ''
    if reg_champ.strip():
        texto = _html_a_texto(reg_champ) if champ.get('regulationsFormat') == 'html' else reg_champ.strip()
        texto, rec = _recortar_contexto(texto, _CTX_REGLAMENTO_CAMPEONATO_MAX)
        usado['reglamentoCampeonato'] = True
        usado['recortado'] = usado['recortado'] or rec
        lineas += ['', '=== REGLAMENTO DEL CAMPEONATO (manda sobre el de la organización) ===', texto]

    texto_org = _reglamento_org_a_texto(org.get('reglamento') or {})
    if texto_org:
        texto_org, rec = _recortar_contexto(texto_org, _CTX_REGLAMENTO_ORG_MAX)
        usado['reglamentoOrganizacion'] = True
        usado['recortado'] = usado['recortado'] or rec
        lineas += ['', '=== REGLAMENTO GENERAL DE LA ORGANIZACIÓN ===', texto_org]

    cfg = champ.get('penaltiesConfig') or {}
    presets = [p for p in (cfg.get('presets') or []) if p.get('active', True) and p.get('id')]
    if presets:
        usado['sanciones'] = len(presets)
        lineas += ['', '=== CATÁLOGO DE SANCIONES DEL CAMPEONATO (usa su "id" en presetId) ===']
        for p in presets:
            efectos = []
            danos = p.get('damagePoints')
            if isinstance(danos, list) and len(danos) == 4:
                efectos.append('según daños (usa nivelDanos): sin daños -{} / leves -{} / moderados -{} / graves -{} puntos'.format(*danos))
            elif p.get('points'):
                efectos.append(f'-{p["points"]} puntos de campeonato')
            if p.get('type') == 'position' and p.get('positionsLost'):
                efectos.append(f'-{p["positionsLost"]} posiciones en el resultado de la carrera')
            if p.get('warningPoints'):
                efectos.append(f'+{p["warningPoints"]} puntos de licencia')
            if p.get('timeSeconds'):
                efectos.append(f'+{p["timeSeconds"]} s')
            if p.get('type') == 'disqualification':
                efectos.append('descalificación')
            lineas.append(f'- id="{p["id"]}"' + (f' (art. {p["article"]})' if p.get('article') else '') + f' · {p.get("name") or ""}: {p.get("description") or ""}'
                          f' [{", ".join(efectos) or "sin efecto en puntos"}]')
    if cfg.get('warningThreshold'):
        lineas.append(f'Umbrales: al acumular {cfg["warningThreshold"]} puntos de licencia se restan '
                      f'{cfg.get("autoPointsPenalty") or 10} puntos automáticamente'
                      + (f'; con {cfg["autoDisqualifyThreshold"]} hay descalificación.' if cfg.get('autoDisqualifyThreshold') else '.'))

    if accused_names:
        lineas += ['', '=== HISTORIAL DE SANCIONES DEL/LOS ACUSADO(S) EN ESTE CAMPEONATO ===']
        for nombre in accused_names:
            previas = []
            for snap in champ_ref.collection('penalties').where('driverName', '==', nombre).stream():
                pen = snap.to_dict() or {}
                if pen.get('status') == 'revoked' or pen.get('claimId') == claim.get('id'):
                    continue
                previas.append(pen)
            amonestacion = sum(int(p.get('warningPoints') or 0) for p in previas)
            usado['historial'][nombre] = {'sanciones': len(previas), 'amonestacion': amonestacion}
            if not previas:
                lineas.append(f'{nombre}: sin sanciones previas.')
                continue
            previas.sort(key=lambda p: p.get('round') or 0)
            detalle = '; '.join(
                f'R{p.get("round") or "?"} {p.get("name") or p.get("type") or "sanción"}'
                for p in previas[-_CTX_HISTORIAL_MAX:]
            )
            lineas.append(f'{nombre}: {len(previas)} sanción(es), {amonestacion} puntos de licencia acumulados. {detalle}')

    track_id = claim.get('trackId')
    if track_id:
        track_snap = champ_ref.collection('tracks').document(str(track_id)).get()
        reglas = (track_snap.to_dict() or {}).get('rules') or {} if track_snap.exists else {}
        vistos = set()
        sala = []
        for clave, etiqueta in _SALA_RELEVANTE.items():
            if clave in reglas and reglas[clave] not in (None, '') and etiqueta not in vistos:
                vistos.add(etiqueta)
                sala.append(f'- {etiqueta}: {reglas[clave]}')
        if sala:
            usado['salaCarrera'] = True
            lineas += ['', '=== CONFIGURACIÓN DE SALA DE ESA CARRERA (lo que el propio juego ya penaliza) ==='] + sala

    # Descargos de los acusados (reglamento 6.6.3): su versión antes de resolver
    descargos = [d.to_dict() or {} for d in champ_ref.collection('defenses').where('claimId', '==', claim.get('id') or '').stream()]
    usado['descargos'] = len(descargos)
    lineas += ['', '=== DESCARGOS DE LOS ACUSADOS (su versión de lo ocurrido; valóralos frente a las pruebas) ===']
    if descargos:
        for d in descargos:
            texto, _ = _recortar_contexto((d.get('text') or '').strip(), 2000)
            videos = ', '.join(d.get('evidence') or [])
            lineas.append(f'{d.get("accusedName") or "?"}: {texto}' + (f' (vídeos del acusado: {videos})' if videos else ''))
    else:
        lineas.append('Ningún acusado ha presentado descargo.')

    criterio = (cfg.get('stewardCriteria') or '').strip()
    if criterio:
        criterio, rec = _recortar_contexto(criterio, _CTX_CRITERIO_MAX)
        usado['criterio'] = True
        usado['recortado'] = usado['recortado'] or rec
        lineas += ['', '=== CRITERIO DE LOS COMISARIOS (cómo suelen aplicar el reglamento) ===', criterio]

    precedentes = _precedentes_reclamacion(db, champ_ref, champ, claim, accused_names)
    usado['precedentes'] = len(precedentes)
    usado['_precedentes'] = precedentes
    if precedentes:
        lineas += ['', '=== RESOLUCIONES ANTERIORES DE LOS COMISARIOS (precedentes, de más a menos parecidas) ===']
        for i, p in enumerate(precedentes, 1):
            lineas.append(
                f'[P{i}] {p["campeonato"]} · {p["carrera"]} · {p["reclamante"]} contra {p["acusados"]}. '
                f'Hechos: {p["hechos"]} → Reclamación {p["decision"]}'
                + (f'; sanción: {p["sancion"]}' if p['sancion'] else '')
                + f'. Resolución: {p["resolucion"]}'
                + (' (el comisario corrigió la sugerencia de la IA en este caso: pesa más)' if p['corregido'] else '')
            )

    return lineas, usado


_PALABRAS_VACIAS = {
    'para', 'pero', 'como', 'esta', 'este', 'estaba', 'cuando', 'donde', 'desde', 'hasta', 'sobre', 'entre',
    'tras', 'porque', 'pues', 'muy', 'mas', 'más', 'sin', 'con', 'que', 'del', 'los', 'las', 'una', 'uno',
    'vuelta', 'curva', 'carrera', 'piloto', 'video', 'vídeo', 'minuto',
}


def _palabras_clave(texto: str) -> set[str]:
    import unicodedata
    plano = unicodedata.normalize('NFD', (texto or '').lower())
    plano = ''.join(c for c in plano if unicodedata.category(c) != 'Mn')
    return {w for w in re.findall(r'[a-z0-9]{4,}', plano) if w not in _PALABRAS_VACIAS}


def _precedentes_reclamacion(db, champ_ref, champ: dict, claim: dict, accused_names: list[str]) -> list[dict]:
    """Resoluciones anteriores de la organización más parecidas a esta
    reclamación, para que la IA sea coherente con el criterio de los
    comisarios. No es un modelo entrenado: se eligen por parecido (palabras de
    los hechos, pilotos y circuito) y pesan más los casos en que el comisario
    corrigió a la IA."""
    org_id = champ.get('orgId')
    campeonatos = []
    if org_id:
        for snap in db.collection('championships').where('orgId', '==', org_id).stream():
            campeonatos.append((snap.reference, snap.to_dict() or {}))
    if not any(ref.id == champ_ref.id for ref, _ in campeonatos):
        campeonatos.append((champ_ref, champ))

    clave_actual = _palabras_clave(claim.get('description') or '')
    implicados = {n.strip().lower() for n in accused_names + [claim.get('reporterName') or ''] if n and n.strip()}
    pista = (claim.get('trackName') or '').strip().lower()

    candidatos = []
    for ref, datos in campeonatos:
        for snap in ref.collection('claims').stream():
            c = snap.to_dict() or {}
            if snap.id == claim.get('id') or c.get('status') not in ('accepted', 'rejected'):
                continue
            if not (c.get('resolution') or '').strip():
                continue
            claves = _palabras_clave(c.get('description') or '')
            union = clave_actual | claves
            puntos = 10 * (len(clave_actual & claves) / len(union)) if union else 0
            nombres = {n.strip().lower() for n in (c.get('accusedNames') or []) + [c.get('reporterName') or ''] if n}
            if implicados & nombres:
                puntos += 2
            if pista and (c.get('trackName') or '').strip().lower() == pista:
                puntos += 1
            corregido = (c.get('ia') or {}).get('coincide') is False
            if corregido:
                puntos += 3
            candidatos.append((puntos, c.get('resolvedAt') or '', ref, datos, c, corregido))

    candidatos.sort(key=lambda x: (x[0], x[1]), reverse=True)
    elegidos = []
    for puntos, _, ref, datos, c, corregido in candidatos[:_CTX_PRECEDENTES_MAX]:
        sancion = ''
        if c.get('penaltyId'):
            pen = ref.collection('penalties').document(c['penaltyId']).get()
            pd = pen.to_dict() or {} if pen.exists else {}
            if pd.get('status') == 'revoked':
                sancion = 'sanción revocada después'
            elif pd:
                efectos = []
                if pd.get('points'):
                    efectos.append(f'-{pd["points"]} pts')
                if pd.get('warningPoints'):
                    efectos.append(f'+{pd["warningPoints"]} pts de licencia')
                sancion = f'{pd.get("name") or "sanción"}' + (f' ({", ".join(efectos)})' if efectos else '')
        elegidos.append({
            'campeonato': datos.get('name') or ref.id,
            'carrera': f'{c.get("trackName") or "?"} R{c.get("round") or "?"}',
            'reclamante': c.get('reporterName') or '?',
            'acusados': ', '.join(c.get('accusedNames') or []) or '?',
            'hechos': _recortar_contexto(c.get('description') or '', _CTX_PRECEDENTE_TEXTO_MAX)[0],
            'decision': 'aceptada' if c.get('status') == 'accepted' else 'rechazada',
            'sancion': sancion,
            'resolucion': _recortar_contexto(c.get('resolution') or '', _CTX_PRECEDENTE_TEXTO_MAX)[0],
            'corregido': corregido,
        })
    return elegidos


_RESPUESTA_SCHEMA = {
    'type': 'OBJECT',
    'properties': {
        'observacion': {'type': 'STRING'},
        'valoracion': {'type': 'STRING', 'enum': ['incidente_de_carrera', 'responsabilidad_del_acusado',
                                                  'responsabilidad_del_reclamante', 'no_concluyente']},
        'decision': {'type': 'STRING', 'enum': ['aceptar', 'rechazar']},
        'presetId': {'type': 'STRING', 'nullable': True},
        'nivelDanos': {'type': 'INTEGER', 'nullable': True,
                       'description': '0 sin daños, 1 leves, 2 moderados, 3 graves (solo si la sanción es según daños)'},
        'articulos': {'type': 'ARRAY', 'items': {'type': 'STRING'}},
        'justificacion': {'type': 'STRING'},
        'resolucion': {'type': 'STRING'},
        'precedentes': {'type': 'ARRAY', 'items': {'type': 'STRING'}},
    },
    'required': ['observacion', 'valoracion', 'decision', 'articulos', 'justificacion', 'resolucion'],
}


@https_fn.on_request(region='us-central1', secrets=['GEMINI_API_KEY'], timeout_sec=120)
def suggest_claim_resolution(req: https_fn.Request) -> https_fn.Response:
    if req.method == 'OPTIONS':
        return https_fn.Response('', status=204, headers=_ROLE_CORS)
    if req.method != 'POST':
        return _role_json({'ok': False, 'error': 'Method not allowed'}, 405)

    auth_header = req.headers.get('Authorization', '')
    if not auth_header.startswith('Bearer '):
        return _role_json({'ok': False, 'error': 'Falta token de autorización'}, 401)

    id_token = auth_header.split(' ', 1)[1]
    try:
        caller_claims = fb_auth.verify_id_token(id_token)
    except Exception:
        return _role_json({'ok': False, 'error': 'Token inválido o expirado'}, 401)

    body = req.get_json(silent=True) or {}
    championship_id = (body.get('championshipId') or '').strip()
    claim_id = (body.get('claimId') or '').strip()
    if not championship_id or not claim_id:
        return _role_json({'ok': False, 'error': 'Falta championshipId o claimId'}, 400)

    db = fb_firestore.client()
    champ_ref = db.collection('championships').document(championship_id)
    champ_snap = champ_ref.get()
    if not champ_snap.exists:
        return _role_json({'ok': False, 'error': 'Campeonato no encontrado'}, 404)
    champ = champ_snap.to_dict()
    org_id = champ.get('orgId')

    caller_org_role = (caller_claims.get('orgs') or {}).get(org_id)
    caller_rank = _ROLE_RANK.get(caller_org_role, 0)
    if not caller_claims.get('platformOwner') and caller_rank < _ROLE_RANK['comisario']:
        return _role_json({'ok': False, 'error': 'Requiere rol de comisario en esta organización'}, 403)

    # Asignación por campeonato (ADR-009): un comisario (rango exacto, no
    # director_liga/organizador que ya pasan por encima) solo puede pedir
    # sugerencias en campeonatos a los que está asignado — igual que
    # canRefereeChamp() en firestore.rules. `comisarioUids` ausente/null =
    # sin restringir (legacy). Sin este chequeo, un comisario no asignado
    # podría gastar la cuota mensual de IA de la org en un campeonato que no
    # arbitra.
    if not caller_claims.get('platformOwner') and caller_rank < _ROLE_RANK['director_liga']:
        assigned = champ.get('comisarioUids')
        if assigned is not None and caller_claims['uid'] not in assigned:
            return _role_json({'ok': False, 'error': 'No estás asignado a este campeonato'}, 403)

    # Gemini tiene coste por llamada (facturado a nosotros, no al organizador),
    # así que esta función solo se sirve a organizaciones en el plan 'pro_ia'
    # (el tier superior que incluye IA — Starter y Pro "a secas" NO la
    # incluyen) o exentas de facturación. El chequeo de rol de arriba ya
    # exige comisario+, pero eso no basta: un comisario de una org sin ese
    # plan también queda bloqueado aquí.
    org_ref = db.collection('organizations').document(org_id) if org_id else None
    org_snap = org_ref.get() if org_ref else None
    org = org_snap.to_dict() if org_snap and org_snap.exists else {}
    is_billing_exempt = bool(org.get('billingExempt'))

    if not caller_claims.get('platformOwner') and not is_billing_exempt and not org.get('aiEnabled'):
        return _role_json({
            'ok': False,
            'error': 'La sugerencia con IA es parte del plan Pro + IA. '
                     'Actualiza el plan de tu organización en Facturación para usarla.',
        }, 402)

    claim_snap = champ_ref.collection('claims').document(claim_id).get()
    if not claim_snap.exists:
        return _role_json({'ok': False, 'error': 'Reclamación no encontrada'}, 404)
    claim = claim_snap.to_dict()

    evidence = claim.get('evidence') or []
    if isinstance(evidence, str):
        evidence = [evidence] if evidence else []
    youtube_urls = [u for u in evidence if u and _is_youtube_url(u)]
    skipped_urls = [u for u in evidence if u and not _is_youtube_url(u)]

    if not youtube_urls:
        return _role_json({
            'ok': False,
            'error': 'No hay ningún video de YouTube en la evidencia de esta reclamación — Gemini solo puede '
                     'analizar videos de YouTube por URL directa.',
            'skippedUrls': skipped_urls,
        }, 422)

    # Gemini solo ve videos públicos: con uno privado responde 403
    # «The caller does not have permission», que parecía un fallo de la clave.
    privados = [u for u in youtube_urls if not _youtube_accesible(u)]
    if privados:
        return _role_json({
            'ok': False,
            'error': 'Gemini no puede ver estos videos porque están en «Privado» en YouTube: '
                     + ', '.join(privados) + '. Cámbialos a «Público» en YouTube Studio y vuelve a pedir la sugerencia.',
            'privateUrls': privados,
        }, 422)

    # Tope de uso mensual (se comprueba después de validar los videos, para
    # que una reclamación sin video válido no gaste cupo) — acota el coste de Gemini incluso dentro de un
    # plan de pago. billingExempt (GT7 ESP) no tiene tope, y platformOwner
    # tampoco consume el cupo de una organización ajena (mismo criterio que
    # el chequeo de plan de arriba). La transacción evita que dos llamadas
    # casi simultáneas se cuelen ambas justo en el límite (leer-comprobar-
    # incrementar no es atómico sin ella).
    cupo_consumido = False
    current_month = datetime.now(timezone.utc).strftime('%Y-%m')
    if org_ref and not is_billing_exempt and not caller_claims.get('platformOwner'):
        cap = (org.get('limits') or {}).get('maxAiSuggestionsPerMonth', _AI_MONTHLY_CAP_DEFAULT)

        @fb_firestore.transactional
        def _check_and_bump_ai_usage(transaction):
            snap = org_ref.get(transaction=transaction)
            usage = (snap.to_dict() or {}).get('aiUsage') or {}
            count = usage.get('count', 0) if usage.get('month') == current_month else 0
            if count >= cap:
                return False
            transaction.set(org_ref, {
                'aiUsage': {'month': current_month, 'count': count + 1},
                'updatedAt': fb_firestore.SERVER_TIMESTAMP,
            }, merge=True)
            return True

        cupo_consumido = _check_and_bump_ai_usage(db.transaction())
        if not cupo_consumido:
            return _role_json({
                'ok': False,
                'error': f'Se alcanzó el límite de {cap} sugerencias de IA este mes para tu organización. '
                         'Vuelve a intentarlo el próximo mes, o contacta al Administrador de Plataforma.',
            }, 429)

    accused_list = claim.get('accusedNames') or ([claim.get('accusedName')] if claim.get('accusedName') else [])
    accused = ', '.join(accused_list)
    claim['id'] = claim_id
    contexto, contexto_usado = _contexto_reclamacion(db, champ_ref, champ, org, claim, accused_list)
    lista_precedentes = contexto_usado.pop('_precedentes', [])
    ids_validos = {p.get('id') for p in ((champ.get('penaltiesConfig') or {}).get('presets') or [])
                   if p.get('active', True) and p.get('id')}

    prompt_lines = [
        'Eres un asistente para comisarios de una liga de sim racing de Gran Turismo 7. '
        'Analiza el/los video(s) del incidente reportado y da una SUGERENCIA de resolución — '
        'no un fallo definitivo, la decisión final la toma siempre el comisario humano.',
        'Básate SOLO en el reglamento, el catálogo de sanciones, el historial, la configuración de sala, '
        'el criterio de los comisarios y las resoluciones anteriores '
        'que se incluyen abajo. No inventes normas ni sanciones que no estén ahí. Si el reglamento no cubre '
        'el caso, dilo en la justificación y deja "articulos" vacío.',
        '',
        '=== RECLAMACIÓN ===',
        f'Reclamante: {claim.get("reporterName") or "?"}',
        f'Piloto(s) acusado(s): {accused or "?"}',
        f'Carrera: {claim.get("trackName") or "?"} (ronda {claim.get("round") or "?"})',
    ]
    if claim.get('lap'):
        prompt_lines.append(f'Vuelta reportada: {claim["lap"]}')
    if claim.get('minute'):
        prompt_lines.append(f'Minuto reportado: {claim["minute"]}')
    prompt_lines.append(f'Descripción del reclamante: {claim.get("description") or ""}')
    prompt_lines += contexto
    prompt_lines += [
        '',
        '=== CÓMO RESPONDER ===',
        'Responde en español con el JSON pedido:',
        '- observacion: qué se ve en el video y en qué momento aproximado (máx. 60 palabras).',
        '- valoracion: incidente de carrera, responsabilidad del acusado, del reclamante, o no concluyente.',
        '- decision: aceptar o rechazar la reclamación.',
        '- nivelDanos: si la sanción es «según daños», el nivel de daños del coche afectado visto en el video '
        '(0 sin daños, 1 leves, 2 moderados, 3 graves, según el reglamento); si no, null.',
        '- presetId: el id EXACTO de la sanción del catálogo que corresponde, o null si se rechaza o ninguna encaja. '
        'Ten en cuenta la reincidencia del historial y lo que ya penalizó el juego según la sala.',
        '- articulos: los apartados del reglamento en que te basas, citando su numeración o título tal cual aparecen.',
        '- justificacion: por qué, relacionando lo observado con esos artículos (máx. 80 palabras).',
        '- resolucion: texto breve y neutral listo para publicar como resolución (máx. 60 palabras). Lo leen los '
        'pilotos: no menciones precedentes ni referencias como [P1], que solo ve el comisario.',
        '- precedentes: las referencias [P1], [P2]… de las resoluciones anteriores que sean casos realmente '
        'parecidos y en las que te apoyas (vacío si ninguna lo es). Sé coherente con ellas: ante hechos '
        'equivalentes, la misma decisión y una sanción equivalente; si te apartas, explica por qué en la '
        'justificación. Si un precedente contradice el reglamento, manda el reglamento.',
    ]
    prompt = '\n'.join(prompt_lines)

    parts = [{'text': prompt}] + [{'fileData': {'fileUri': u}} for u in youtube_urls]

    api_key = os.environ.get('GEMINI_API_KEY', '')
    if not api_key:
        return _role_json({'ok': False, 'error': 'GEMINI_API_KEY no configurada en Secret Manager'}, 500)

    gemini_url = (
        f'https://generativelanguage.googleapis.com/v1beta/models/{_GEMINI_MODEL}:generateContent'
        f'?key={api_key}'
    )
    payload = json.dumps({
        'contents': [{'parts': parts}],
        'generationConfig': {'responseMimeType': 'application/json', 'responseSchema': _RESPUESTA_SCHEMA},
    }).encode('utf-8')
    gemini_req = urllib.request.Request(
        gemini_url, data=payload, headers={'Content-Type': 'application/json'}, method='POST'
    )
    try:
        with urllib.request.urlopen(gemini_req, timeout=100) as resp:
            result = json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', errors='ignore')
        if cupo_consumido:
            _devolver_uso_ia(db, org_ref, current_month)
        if e.code == 403 and 'caller does not have permission' in detail:
            # Desde diciembre de 2026 responde esto mismo a los «Ocultos»
            return _role_json({
                'ok': False,
                'error': 'Gemini no puede ver el video porque está en «Oculto» en YouTube: ahora solo admite videos '
                         'públicos. Cámbialo a «Público» en YouTube Studio (o pídeselo al piloto si es suyo) y vuelve '
                         'a pedir la sugerencia. Videos de esta reclamación: ' + ', '.join(youtube_urls),
            }, 422)
        return _role_json({'ok': False, 'error': f'Error de Gemini ({e.code}): {detail[:300]}'}, 502)
    except Exception as e:
        if cupo_consumido:
            _devolver_uso_ia(db, org_ref, current_month)
        return _role_json({'ok': False, 'error': f'Error llamando a Gemini: {e}'}, 502)

    try:
        raw_text = result['candidates'][0]['content']['parts'][0]['text']
    except (KeyError, IndexError, TypeError):
        return _role_json({'ok': False, 'error': 'Respuesta inesperada de Gemini', 'raw': result}, 502)

    try:
        data = json.loads(raw_text)
    except (ValueError, TypeError):
        data = None

    if not isinstance(data, dict):
        # Sin JSON válido se devuelve el texto tal cual: sigue siendo útil.
        return _role_json({
            'ok': True, 'suggestion': (raw_text or '').strip(), 'structured': None,
            'context': contexto_usado, 'analyzedUrls': youtube_urls, 'skippedUrls': skipped_urls,
        })

    preset_id = data.get('presetId')
    if preset_id not in ids_validos:
        # Un id que no existe en el catálogo no puede preseleccionar nada.
        preset_id = None
    if data.get('decision') == 'rechazar':
        preset_id = None
    data['presetId'] = preset_id

    articulos = [a for a in (data.get('articulos') or []) if isinstance(a, str) and a.strip()]
    data['articulos'] = articulos
    citados = []
    for ref in data.get('precedentes') or []:
        m = re.search(r'(\d+)', str(ref))
        i = int(m.group(1)) - 1 if m else -1
        if 0 <= i < len(lista_precedentes) and not any(c['ref'] == f'P{i + 1}' for c in citados):
            p = lista_precedentes[i]
            citados.append({'ref': f'P{i + 1}', 'texto': f'{p["carrera"]} ({p["campeonato"]}): reclamación {p["decision"]}'
                            + (f', {p["sancion"]}' if p['sancion'] else '') + f'. {p["resolucion"]}'})
    data['precedentesCitados'] = citados
    data['resolucion'] = _sin_referencias(data.get('resolucion'))
    suggestion = '\n'.join(filter(None, [
        f'1) {data.get("observacion") or ""}'.strip(),
        f'2) Valoración: {(data.get("valoracion") or "").replace("_", " ")} · Decisión: {data.get("decision") or "?"}',
        f'3) {data.get("justificacion") or ""}'.strip(),
        ('Artículos: ' + '; '.join(articulos)) if articulos else 'Artículos: el reglamento no cubre el caso de forma explícita.',
    ]))

    return _role_json({
        'ok': True,
        'suggestion': suggestion,
        'structured': data,
        'context': contexto_usado,
        'analyzedUrls': youtube_urls,
        'skippedUrls': skipped_urls,
    })

# ══════════════════════════════════════════════════════════════════════════
# Asignación automática de autos al cerrar el plazo de declaración
#
# En campeonatos con uso de autos «declarado», el piloto que ya tiene división
# y al cerrar el plazo no ha declarado sus autos recibe autos al azar del
# catálogo del campeonato, sin repetir modelo, hasta completar 2 (o el máximo
# por piloto, si es menor). Quien declaró uno solo conserva el suyo y se le
# completa el que falta.
#
# El plazo es el día `declarationDeadline` entero en hora de España: el
# formulario de declaración lo cierra a las 23:59:59 de ese día.
#
# Se ejecuta cada 15 minutos. `carAutoAssignment.deadline` marca la fecha de
# plazo ya procesada, así que cada plazo se procesa una sola vez (si el
# organizador cambia la fecha, se vuelve a procesar con la nueva). Va fuera de
# `carUsageTracking` para que guardar el formulario del campeonato no lo borre.
# ══════════════════════════════════════════════════════════════════════════

_ZONA_ESPANA = 'Europe/Madrid'
_AUTOS_AUTOASIGNADOS = 2
_PLAZO_MAX_ANTIGUEDAD_DIAS = 30
_CATEGORIA_A_CLASE = {'Gr1': 'Gr.1', 'Gr2': 'Gr.2', 'Gr3': 'Gr.3', 'Gr4': 'Gr.4', 'GrB': 'Gr.B', 'Street': 'Gr.N', 'GrX': 'Gr.X'}


def _pilotos_planos(registrations: list) -> list[dict]:
    """Mismo aplanado que flattenRegistrations() del cliente."""
    planos = []
    for reg in registrations or []:
        drivers = reg.get('drivers') or []
        if drivers:
            for d in drivers:
                planos.append({**d, 'id': f'{reg.get("id")}_{d.get("gt7Id") or d.get("psnId")}',
                               'status': reg.get('status')})
        else:
            planos.append(reg)
    return planos


def _cumple_limitadores(car: dict, lim: dict) -> bool:
    """Mismos limitadores que aplicarLimitadores() en la web (carUsageCalculator.js).
    Un dato que falta en el coche no lo descarta."""
    if not lim:
        return True
    traccion = set(lim.get('traccion') or [])
    fabricantes = set(lim.get('fabricantes') or [])
    if traccion and car.get('driveTrain') and car['driveTrain'] not in traccion:
        return False
    if fabricantes and car.get('manufacturer') and car['manufacturer'] not in fabricantes:
        return False
    if lim.get('ppMax') and car.get('pp') is not None and car['pp'] > lim['ppMax']:
        return False
    if lim.get('cvMax') and car.get('power') is not None and car['power'] > lim['cvMax']:
        return False
    if lim.get('pesoMin') and car.get('weight') is not None and car['weight'] < lim['pesoMin']:
        return False
    return True


def _autos_permitidos(db, champ: dict) -> list[str]:
    cut = champ.get('carUsageTracking') or {}
    # Lista negra del organizador: nunca se sortea un auto excluido.
    excluidos = {c for c in (cut.get('excludedCars') or []) if isinstance(c, str)}
    lim = cut.get('limitadores') or {}
    catalogo = cut.get('carCatalog') or []
    if catalogo:
        nombres = [c if isinstance(c, str) else (c or {}).get('name') for c in catalogo if c]
        nombres = [n for n in nombres if n and n not in excluidos]
        if not lim:
            return nombres
        datos = {}
        for snap in db.collection('cars').stream():
            car = snap.to_dict() or {}
            if car.get('name') in nombres:
                datos[car['name']] = car
        return [n for n in nombres if _cumple_limitadores(datos.get(n, {}), lim)]
    clases = {_CATEGORIA_A_CLASE[c] for c in (champ.get('categories') or []) if c in _CATEGORIA_A_CLASE}
    if not clases:
        # Sin clase de GT7 reconocible no se sortea entre los 574 coches del juego.
        return []
    nombres = set()
    for snap in db.collection('cars').stream():
        car = snap.to_dict() or {}
        if car.get('carClass') in clases and car.get('name') and car['name'] not in excluidos and _cumple_limitadores(car, lim):
            nombres.add(car['name'])
    return sorted(nombres)


def asignar_autos_campeonato(db, champ_ref, champ: dict, dry_run: bool = False, rng=None) -> dict:
    """Asigna autos a los pilotos con división que no completaron su
    declaración. Devuelve un resumen; con dry_run no escribe nada."""
    import random
    rng = rng or random.SystemRandom()
    cut = champ.get('carUsageTracking') or {}
    objetivo = min(_AUTOS_AUTOASIGNADOS, int(cut.get('maxCarsPerDriver') or _AUTOS_AUTOASIGNADOS))
    permitidos = _autos_permitidos(db, champ)
    resumen = {'asignados': {}, 'sinInscripcion': [], 'sinCatalogo': not permitidos, 'objetivo': objetivo, 'revisados': 0}
    if not permitidos:
        return resumen

    canon = {}
    for snap in db.collection('pilotIdentities').stream():
        ident = snap.to_dict() or {}
        for alias in ident.get('aliases') or []:
            if ident.get('canonical'):
                canon[str(alias).strip().lower()] = str(ident['canonical']).strip()

    def clave(nombre):
        limpio = str(nombre or '').strip()
        return canon.get(limpio.lower(), limpio).lower()

    pilotos = [p for p in _pilotos_planos(champ.get('registrations') or []) if p.get('status') != 'rejected']
    declaraciones = {snap.id: (snap.to_dict() or {}).get('cars') or []
                     for snap in champ_ref.collection('declarations').stream()}

    batch = db.batch()
    escrituras = 0
    vistos = set()
    for div in champ_ref.collection('divisions').stream():
        for nombre in (div.to_dict() or {}).get('drivers') or []:
            resumen['revisados'] += 1
            k = clave(nombre)
            piloto = next((p for p in pilotos
                           if any(v and clave(v) == k for v in (p.get('gt7Id'), p.get('psnId'), p.get('name')))), None)
            if not piloto:
                resumen['sinInscripcion'].append(nombre)
                continue
            doc_id = str(piloto['id']).replace('/', '_')
            if doc_id in vistos:
                continue
            vistos.add(doc_id)
            actuales = declaraciones.get(doc_id, piloto.get('declaredCars') or [])
            faltan = objetivo - len(actuales)
            if faltan <= 0:
                continue
            candidatos = [c for c in permitidos if c not in actuales]
            nuevos = rng.sample(candidatos, min(faltan, len(candidatos)))
            if not nuevos:
                continue
            resumen['asignados'][nombre] = {'antes': list(actuales), 'nuevos': nuevos}
            if not dry_run:
                batch.set(champ_ref.collection('declarations').document(doc_id), {
                    'cars': list(actuales) + nuevos,
                    'updatedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
                    'autoAssigned': nuevos,
                })
                escrituras += 1
    if not dry_run:
        batch.set(champ_ref, {'carAutoAssignment': {
            'deadline': cut.get('declarationDeadline'),
            'at': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'),
            'assigned': resumen['asignados'],
            'unmatched': resumen['sinInscripcion'],
        }}, merge=True)
        batch.commit()
    return resumen


@scheduler_fn.on_schedule(schedule='every 15 minutes', timezone=scheduler_fn.Timezone(_ZONA_ESPANA),
                          region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def auto_assign_declared_cars(event: scheduler_fn.ScheduledEvent) -> None:
    from zoneinfo import ZoneInfo
    hoy = datetime.now(ZoneInfo(_ZONA_ESPANA)).date()
    db = fb_firestore.client()
    for snap in db.collection('championships').stream():
        champ = snap.to_dict() or {}
        cut = champ.get('carUsageTracking') or {}
        plazo_txt = cut.get('declarationDeadline')
        if not cut.get('enabled') or cut.get('mode') == 'fixed' or not plazo_txt:
            continue
        if not (champ.get('divisionsConfig') or {}).get('enabled'):
            continue
        try:
            plazo = datetime.strptime(plazo_txt, '%Y-%m-%d').date()
        except ValueError:
            continue
        if not (plazo < hoy and (hoy - plazo).days <= _PLAZO_MAX_ANTIGUEDAD_DIAS):
            continue
        if (champ.get('carAutoAssignment') or {}).get('deadline') == plazo_txt:
            continue
        try:
            resumen = asignar_autos_campeonato(db, snap.reference, champ)
        except Exception:
            print(f'[auto_assign_declared_cars] {snap.id}: {tb.format_exc()}')
            continue
        nombre = champ.get('name') or snap.id
        if resumen['sinCatalogo']:
            _send_telegram_message(f'🚗 <b>{nombre}</b>: cerró la declaración de autos pero no hay catálogo '
                                   'de autos con el que sortear. No se asignó nada.')
            continue
        lineas = [f'🚗 <b>{nombre}</b> — cierre de declaración de autos ({plazo_txt})']
        if resumen['asignados']:
            lineas.append(f'Asignados al azar a {len(resumen["asignados"])} piloto(s):')
            for piloto, a in resumen['asignados'].items():
                previos = f' (ya tenía: {", ".join(a["antes"])})' if a['antes'] else ''
                lineas.append(f'• {piloto}: {", ".join(a["nuevos"])}{previos}')
        elif resumen['revisados'] == 0:
            lineas.append('No hay pilotos asignados a divisiones, así que no se asignó ningún auto.')
        else:
            lineas.append(f'Los {resumen["revisados"]} pilotos con división tenían sus autos declarados.')
        if resumen['sinInscripcion']:
            lineas.append(f'⚠️ Sin inscripción que cuadre (no se les asignó nada): {", ".join(resumen["sinInscripcion"])}')
        _send_telegram_message('\n'.join(lineas))


# ══════════════════════════════════════════════════════════════════════════
# Cierre de la confirmación de continuidad de una nueva edición
#
# Un campeonato creado con «Nueva edición» (campo `edition`) trae a los
# pilotos de la anterior como inscripciones pendientes (`carryover`). Cada uno
# responde desde la web (subcolección `continuations`). Al vencer
# `edition.continuityDeadline` (fin del día en hora de España):
#   - confirmó     → status 'approved'
#   - no continúa  → status 'withdrawn'
#   - sin respuesta→ status 'withdrawn' (continuity 'expired'): baja, plaza libre
# Misma lógica que sincronizarContinuidad() en src/app/utils/newEdition.js.
# `edition.continuityClosedFor` guarda el plazo ya cerrado para no repetir.
# ══════════════════════════════════════════════════════════════════════════

def cerrar_continuidad(champ_ref, champ: dict, dry_run: bool = False) -> dict:
    ahora = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
    respuestas = {snap.id: (snap.to_dict() or {}).get('status')
                  for snap in champ_ref.collection('continuations').stream()}
    resumen = {'confirmados': [], 'rechazados': [], 'caducados': []}
    registrations = []
    for reg in champ.get('registrations') or []:
        co = reg.get('carryover')
        if co is None or co.get('continuity') not in (None, 'pending'):
            registrations.append(reg)
            continue
        nombre = reg.get('gt7Id') or reg.get('name') or reg.get('psnId') or '?'
        r = respuestas.get(str(reg.get('id') or '').replace('/', '_'))
        if r == 'confirmed':
            continuity, status = 'confirmed', 'approved'
            resumen['confirmados'].append(nombre)
        elif r == 'declined':
            continuity, status = 'declined', 'withdrawn'
            resumen['rechazados'].append(nombre)
        else:
            continuity, status = 'expired', 'withdrawn'
            resumen['caducados'].append(nombre)
        registrations.append({**reg, 'status': status, 'updatedAt': ahora,
                              'carryover': {**co, 'continuity': continuity, 'resolvedAt': ahora}})
    if not dry_run:
        edicion = dict(champ.get('edition') or {})
        edicion['continuityClosedFor'] = edicion.get('continuityDeadline')
        edicion['continuityClosedAt'] = ahora
        champ_ref.update({'registrations': registrations, 'edition': edicion, 'updatedAt': ahora})
    return resumen


@scheduler_fn.on_schedule(schedule='every 15 minutes', timezone=scheduler_fn.Timezone(_ZONA_ESPANA),
                          region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def close_edition_continuity(event: scheduler_fn.ScheduledEvent) -> None:
    from zoneinfo import ZoneInfo
    hoy = datetime.now(ZoneInfo(_ZONA_ESPANA)).date()
    db = fb_firestore.client()
    for snap in db.collection('championships').stream():
        champ = snap.to_dict() or {}
        edicion = champ.get('edition') or {}
        plazo_txt = edicion.get('continuityDeadline')
        if not plazo_txt or edicion.get('continuityClosedFor') == plazo_txt:
            continue
        try:
            plazo = datetime.strptime(plazo_txt, '%Y-%m-%d').date()
        except ValueError:
            continue
        if not plazo < hoy:
            continue
        try:
            resumen = cerrar_continuidad(snap.reference, champ)
        except Exception:
            print(f'[close_edition_continuity] {snap.id}: {tb.format_exc()}')
            continue
        lineas = [f'🔁 <b>{champ.get("name") or snap.id}</b> — cierre de confirmaciones de continuidad ({plazo_txt})',
                  f'✅ Confirmaron: {len(resumen["confirmados"])}']
        if resumen['rechazados']:
            lineas.append(f'🚪 No continúan: {", ".join(resumen["rechazados"])}')
        if resumen['caducados']:
            lineas.append(f'⌛ Baja por no confirmar: {", ".join(resumen["caducados"])}')
        if not resumen['rechazados'] and not resumen['caducados']:
            lineas.append('Todos los pendientes habían confirmado.')
        _send_telegram_message('\n'.join(lineas))


# ══════════════════════════════════════════════════════════════════════════
# Respuesta de continuidad al momento
#
# Antes, la respuesta del piloto se quedaba en `continuations` hasta que el
# admin pulsaba «Aplicar» y hacía el reparto: los que confirmaban no
# aparecían en ninguna sala. Ahora, en cuanto llega una respuesta:
#   - confirmó    → inscripción aprobada y piloto en la sala que le toca por
#                   su ascenso/descenso (si no está ya en alguna: si el admin
#                   lo movió, se respeta)
#   - no continúa → baja y fuera de las salas
#   - el admin la borra (vuelve a «pendiente») → fuera de las salas
# y, si respondió el piloto, aviso por Telegram.
#
# La conciliación recorre a TODOS los veteranos, no solo al de la respuesta:
# así se aplican también las respuestas anteriores a esta función y se
# rehace lo que un guardado del admin con datos viejos hubiera pisado.
# Mismas claves y misma división de destino que el cliente
# (clavePreQualy y divisionDestino en src/app/utils).
# ══════════════════════════════════════════════════════════════════════════

_FLECHA_CONTINUIDAD = {'up': '▲ sube', 'down': '▼ baja', 'stay': '= se mantiene'}


def _clave_sala(reg: dict) -> str:
    """Nombre con el que el piloto figura en las divisiones."""
    return reg.get('name') or reg.get('psnId') or reg.get('gt7Id') or ''


def _claves_piloto(reg: dict) -> set:
    return {str(v).strip().lower() for v in (reg.get('name'), reg.get('psnId'), reg.get('gt7Id')) if v}


def _indice_destino(carryover: dict, num_divs: int) -> int:
    i = int(carryover.get('divisionIndex') or 0)
    i += {'up': -1, 'down': 1}.get(carryover.get('movement'), 0)
    return min(max(0, i), max(0, num_divs - 1))


def conciliar_continuidad(db, champ_id: str, quitar_reg_id: str | None = None, dry_run: bool = False) -> dict:
    """Vuelca las respuestas de continuidad en inscripciones y divisiones.

    @param quitar_reg_id  inscripción cuya respuesta se acaba de borrar: sale
                          de las salas.
    @returns {'cambios': [(reg, nuevo_estado, sala|None)], 'confirmados': n, 'veteranos': n}
    """
    champ_ref = db.collection('championships').document(champ_id)
    ahora = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')

    @fb_firestore.transactional
    def _aplicar(tx):
        champ_snap = champ_ref.get(transaction=tx)
        if not champ_snap.exists:
            return None
        champ = champ_snap.to_dict() or {}
        if not champ.get('edition'):
            return None
        div_snaps = sorted(
            champ_ref.collection('divisions').get(transaction=tx),
            key=lambda s: ((s.to_dict() or {}).get('order') or 0),
        )
        respuestas = {s.id: (s.to_dict() or {}).get('status')
                      for s in champ_ref.collection('continuations').get(transaction=tx)}
        salas = [list((s.to_dict() or {}).get('drivers') or []) for s in div_snaps]
        originales = [list(x) for x in salas]

        def en_alguna_sala(claves):
            return any(str(d).strip().lower() in claves for sala in salas for d in sala)

        def sacar_de_salas(claves):
            for k, sala in enumerate(salas):
                salas[k] = [d for d in sala if str(d).strip().lower() not in claves]

        cambios = []
        registrations = []
        for reg in champ.get('registrations') or []:
            co = reg.get('carryover')
            if co is None:
                registrations.append(reg)
                continue
            doc_id = str(reg.get('id') or '').replace('/', '_')
            respuesta = respuestas.get(doc_id)
            actual = co.get('continuity') or 'pending'
            claves = _claves_piloto(reg)

            if quitar_reg_id and doc_id == quitar_reg_id and respuesta is None:
                sacar_de_salas(claves)

            if respuesta not in ('confirmed', 'declined') or respuesta == actual or actual == 'expired':
                registrations.append(reg)
                continue

            sala = None
            if respuesta == 'confirmed':
                nuevo = {**reg, 'status': 'approved'}
                if salas and not en_alguna_sala(claves):
                    k = _indice_destino(co, len(salas))
                    salas[k].append(_clave_sala(reg))
                    sala = (div_snaps[k].to_dict() or {}).get('name')
            else:
                nuevo = {**reg, 'status': 'withdrawn'}
                sacar_de_salas(claves)
            nuevo['updatedAt'] = ahora
            nuevo['carryover'] = {**co, 'continuity': respuesta, 'resolvedAt': ahora}
            registrations.append(nuevo)
            cambios.append((reg, respuesta, sala))

        veteranos = [r for r in registrations if r.get('carryover')]
        resumen = {
            'cambios': cambios,
            'veteranos': len(veteranos),
            'confirmados': sum(1 for r in veteranos if (r['carryover'].get('continuity') == 'confirmed'
                                                       or respuestas.get(str(r.get('id') or '').replace('/', '_')) == 'confirmed')),
            'champ': champ,
            'salas': {(div_snaps[k].to_dict() or {}).get('name'): salas[k] for k in range(len(salas))},
        }
        if dry_run:
            return resumen
        if cambios:
            tx.update(champ_ref, {'registrations': registrations, 'updatedAt': ahora})
        for k, s in enumerate(div_snaps):
            if salas[k] != originales[k]:
                tx.update(s.reference, {'drivers': salas[k], 'updatedAt': ahora})
        return resumen

    return _aplicar(db.transaction())


@firestore_fn.on_document_written(document='championships/{champId}/continuations/{regId}',
                                  region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def on_continuation_written(event: firestore_fn.Event) -> None:
    champ_id = event.params['champId']
    reg_id = event.params['regId']
    antes = event.data.before.to_dict() if event.data and event.data.before and event.data.before.exists else None
    despues = event.data.after.to_dict() if event.data and event.data.after and event.data.after.exists else None
    db = fb_firestore.client()
    try:
        resumen = conciliar_continuidad(db, champ_id, quitar_reg_id=reg_id if despues is None else None)
    except Exception:
        print(f'[on_continuation_written] {champ_id}/{reg_id}: {tb.format_exc()}')
        return
    if not resumen or not despues:
        return
    estado = despues.get('status')
    # Solo lo que responde el piloto (los cambios del admin los hace él), y
    # solo si la respuesta cambió: pulsar dos veces «Confirmo» no avisa dos veces.
    if despues.get('by', 'piloto') != 'piloto' or (antes or {}).get('status') == estado:
        return
    champ = resumen['champ']
    reg = next((r for r in champ.get('registrations') or []
                if str(r.get('id') or '').replace('/', '_') == reg_id), None)
    if not reg:
        return
    piloto = reg.get('gt7Id') or reg.get('name') or reg.get('psnId') or 'Piloto'
    psn = reg.get('psnId')
    psn_info = f' (PSN: {_esc(psn)})' if psn and psn.lower() != piloto.lower() else ''
    org_tag = ''
    if champ.get('orgId'):
        try:
            org_name = (db.collection('organizations').document(champ['orgId']).get().to_dict() or {}).get('name')
            org_tag = f'🏢 {_esc(org_name)}\n' if org_name else ''
        except Exception:
            pass
    co = reg.get('carryover') or {}
    if estado == 'confirmed':
        sala = next((s for (r, _e, s) in resumen['cambios'] if r.get('id') == reg.get('id')), None)
        if not sala:
            sala = next((nombre for nombre, pilotos in resumen['salas'].items()
                         if any(str(d).strip().lower() in _claves_piloto(reg) for d in pilotos)), None)
        linea_sala = f'📍 {_esc(sala)} ({_FLECHA_CONTINUIDAD.get(co.get("movement"), "")})' if sala \
            else '📍 Sin sala todavía (no hay divisiones creadas)'
        cabecera = '🔁 <b>Continuidad confirmada</b> ✅'
    else:
        linea_sala = f'📍 Venía de {_esc(co.get("divisionName") or "—")}: su plaza queda libre'
        cabecera = '🚪 <b>Se retira del campeonato</b>'
    _send_telegram_message(
        f'{cabecera}\n{org_tag}🏆 {_esc(champ.get("name"))}\n🎮 {_esc(piloto)}{psn_info}\n{linea_sala}\n'
        f'📊 {resumen["confirmados"]} de {resumen["veteranos"]} veteranos confirmados'
    )


# ══════════════════════════════════════════════════════════════════════════
# Aviso de inscripción nueva
#
# Antes lo mandaba el navegador del piloto justo después de guardar: si se
# cortaba la conexión o cerraba la página, la inscripción quedaba guardada y
# el aviso se perdía sin rastro. Aquí sale del propio cambio en Firestore.
# ══════════════════════════════════════════════════════════════════════════

def _inscripciones_nuevas(antes: dict | None, despues: dict | None) -> list[dict]:
    """Inscripciones públicas que están en `despues` y no estaban en `antes`.

    No cuentan las altas manuales del admin ni los veteranos traídos de la
    edición anterior: esos no se han inscrito ellos."""
    previas = {r.get('id') for r in (antes or {}).get('registrations') or []}
    return [r for r in (despues or {}).get('registrations') or []
            if r.get('id') and r['id'] not in previas
            and not r.get('addedByAdmin') and not r.get('carryover')]


def _texto_inscripcion(champ: dict, reg: dict, org_name: str | None = None) -> str:
    org_tag = f'🏢 {_esc(org_name)}\n' if org_name else ''
    campeonato = f'🏆 {_esc(champ.get("name"))}\n'
    pilotos = reg.get('drivers')
    if isinstance(pilotos, list) and pilotos:
        lineas = '\n'.join(
            f'🎮 {_esc(d.get("gt7Id") or d.get("psnId") or "?")}'
            + (f' ({_esc(d["category"])})' if d.get('category') else '')
            for d in pilotos)
        return f'📋 <b>Nueva inscripción de equipo</b>\n{org_tag}{campeonato}👥 {_esc(reg.get("teamName"))}\n{lineas}'
    psn = f' (PSN: {_esc(reg["psnId"])})' if reg.get('psnId') else ''
    piloto = _esc(reg.get('gt7Id') or reg.get('name') or '?')
    return f'📋 <b>Nueva inscripción</b>\n{org_tag}{campeonato}🎮 {piloto}{psn}'


@firestore_fn.on_document_updated(document='championships/{champId}',
                                  region='us-central1', secrets=['TELEGRAM_BOT_TOKEN'])
def on_registration_added(event: firestore_fn.Event) -> None:
    if not event.data or not event.data.before or not event.data.after:
        return
    champ = event.data.after.to_dict() or {}
    nuevas = _inscripciones_nuevas(event.data.before.to_dict(), champ)
    if not nuevas:
        return
    org_name = None
    if champ.get('orgId'):
        try:
            org = fb_firestore.client().collection('organizations').document(champ['orgId']).get()
            org_name = (org.to_dict() or {}).get('name')
        except Exception:
            print(f'[on_registration_added] sin nombre de organización: {tb.format_exc()}')
    for reg in nuevas:
        if not _send_telegram_message(_texto_inscripcion(champ, reg, org_name)):
            print(f'[on_registration_added] aviso NO enviado: {event.params["champId"]}/{reg["id"]}')


# ══════════════════════════════════════════════════════════════════════════
# Páginas de compartición dinámicas
#
# Las previews de enlace (Telegram, WhatsApp…) se pre-generan en el build con
# scripts/generate-share-pages.js, y Firebase Hosting sirve esos archivos
# estáticos ANTES de mirar los rewrites. Esta función solo entra en juego para
# lo que no existía al compilar: un campeonato o un evento creado después del
# último despliegue tendría que esperar a un build nuevo para poder
# compartirse con su banner y su nombre.
#
# Devuelve el mismo HTML que el script: metadatos OG con el banner de la
# propia entidad, redirección a la SPA para quien navegue, y contenido en
# <noscript> para los crawlers que no ejecutan JS.
# ══════════════════════════════════════════════════════════════════════════

_BASE_URL = 'https://imsa.trenkit.com'


def _esc(valor) -> str:
    if valor is None:
        return ''
    return (
        str(valor)
        .replace('&', '&amp;')
        .replace('<', '&lt;')
        .replace('>', '&gt;')
        .replace('"', '&quot;')
        .replace("'", '&#39;')
    )


def _recortar(texto: str, limite: int) -> str:
    """Corta por palabra: partir una a la mitad se ve mal en la preview."""
    if len(texto) <= limite:
        return texto
    corte = texto[:limite].rsplit(' ', 1)[0]
    return f'{corte or texto[:limite]}…'


def _banner_valido(banner) -> bool:
    """Solo sirven URLs http(s): un data URI no lo puede descargar un crawler."""
    if not banner or not isinstance(banner, str):
        return False
    return banner.strip().startswith(('http://', 'https://'))


def _share_html(titulo: str, descripcion: str, imagen: str, url_canonica: str,
                url_destino: str, cuerpo: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{_esc(titulo)}</title>
<meta name="description" content="{_esc(descripcion)}">
<link rel="canonical" href="{_esc(url_canonica)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="GT7 Championships">
<meta property="og:locale" content="es_ES">
<meta property="og:title" content="{_esc(titulo)}">
<meta property="og:description" content="{_esc(descripcion)}">
<meta property="og:url" content="{_esc(url_canonica)}">
<meta property="og:image" content="{_esc(imagen)}">
<meta property="og:image:secure_url" content="{_esc(imagen)}">
<meta property="og:image:alt" content="{_esc(titulo)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="{_esc(titulo)}">
<meta name="twitter:description" content="{_esc(descripcion)}">
<meta name="twitter:image" content="{_esc(imagen)}">
<script>window.location.replace({json.dumps(url_destino)});</script>
<style>
body{{margin:0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;
background:linear-gradient(135deg,#0f172a,#1e3a8a,#1e293b);color:#fff;
min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}}
.caja{{max-width:640px;text-align:center}}
.caja img{{max-width:100%;border-radius:12px;margin-bottom:24px}}
a{{color:#fb923c}}
</style>
</head>
<body>
<div class="caja">
{cuerpo}
<p><a href="{_esc(url_destino)}">Abrir en GT7 Championships</a></p>
</div>
<noscript><p>Continúa a <a href="{_esc(url_destino)}">{_esc(url_destino)}</a></p></noscript>
</body>
</html>"""


def _share_no_encontrado(tipo: str) -> https_fn.Response:
    etiqueta = {'championship': 'Campeonato', 'team': 'Equipo'}.get(tipo, 'Evento')
    html = _share_html(
        f'{etiqueta} no encontrado - GT7 Championships',
        f'Este {etiqueta.lower()} ya no está disponible.',
        f'{_BASE_URL}/og-image.png',
        f'{_BASE_URL}/',
        f'{_BASE_URL}/',
        f'<h1>{etiqueta} no encontrado</h1>',
    )
    # 200 y no 404: los crawlers descartan la preview de un 404, y aquí
    # interesa que al menos se vea la marca.
    return https_fn.Response(html, status=200, headers={
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'public, max-age=300',
    })


@https_fn.on_request(region='us-central1', max_instances=10)
def share_page(req: https_fn.Request) -> https_fn.Response:
    partes = [p for p in (req.path or '').split('/') if p]
    # /share/championship/{id} → ['share', 'championship', '{id}']
    if len(partes) < 3 or partes[0] != 'share':
        return _share_no_encontrado('championship')

    tipo, entidad_id = partes[1], partes[2]
    if tipo not in ('championship', 'event', 'team'):
        return _share_no_encontrado('championship')

    db = fb_firestore.client()
    # Los equipos no tienen página pre-generada en el build: se sirven siempre
    # desde aquí (ver docs/PLAN_EQUIPOS.md).
    coleccion = {'championship': 'championships', 'event': 'events', 'team': 'racingTeams'}[tipo]
    try:
        doc = db.collection(coleccion).document(entidad_id).get()
    except Exception as e:
        print(f'[share_page] Error leyendo {coleccion}/{entidad_id}: {e}')
        return _share_no_encontrado(tipo)

    if not doc.exists:
        return _share_no_encontrado(tipo)

    datos = doc.to_dict() or {}
    ruta = {'championship': 'championships', 'event': 'events', 'team': 'equipos'}[tipo]
    destino = f'{_BASE_URL}/{ruta}?id={entidad_id}'

    # El título y la descripción se calculan igual que en
    # scripts/generate-share-pages.js: un mismo enlace tiene que verse idéntico
    # lo sirva el CDN (build) o esta función (creado después del despliegue).
    if tipo == 'championship':
        titulo = datos.get('name') or 'Campeonato GT7'
        temporada = datos.get('season') or ''
        descripcion = (datos.get('description')
                       or f'{titulo} - Temporada {temporada}.'.replace(' - Temporada .', '.'))
    elif tipo == 'team':
        nombre = datos.get('name') or 'Equipo GT7'
        tag = datos.get('tag') or ''
        titulo = f'{nombre} ({tag})' if tag and tag != nombre else nombre
        miembros = [m for m in (datos.get('members') or []) if m.get('pilot') and not m.get('to')]
        descripcion = (datos.get('description')
                       or f'Equipo de GT7 Championships · {len(miembros)} piloto{"" if len(miembros) == 1 else "s"}.')
    else:
        titulo = datos.get('title') or 'Evento GT7'
        descripcion = (datos.get('description')
                       or f'Inscripciones y detalles de {titulo}.')

    titulo_completo = titulo
    descripcion = _recortar(' '.join(str(descripcion).split()), 200)
    if tipo == 'team':
        # Banner del equipo, o su avatar, o la tarjeta genérica de Equipos.
        banner = next((u for u in (datos.get('bannerUrl'), datos.get('avatarUrl')) if _banner_valido(u)), None)
        imagen = banner.strip() if banner else f'{_BASE_URL}/og-equipos.png'
    else:
        banner = datos.get('banner')
        imagen = banner.strip() if _banner_valido(banner) else f'{_BASE_URL}/og-image.png'

    cuerpo = (f'<img src="{_esc(imagen)}" alt="{_esc(titulo)}">'
              f'<h1>{_esc(titulo)}</h1><p>{_esc(descripcion)}</p>')

    # ?v= lo pone el botón Compartir con la fecha de la última edición: las
    # redes guardan la vista previa por URL (y Facebook/WhatsApp, por og:url),
    # así que la versión tiene que llegar también a og:url o seguirían
    # mostrando la imagen y la descripción antiguas.
    version = re.sub(r'[^a-z0-9]', '', str(req.args.get('v') or '').lower())[:16]
    url_compartida = f'{_BASE_URL}/share/{tipo}/{entidad_id}/' + (f'?v={version}' if version else '')

    html = _share_html(titulo_completo, descripcion, imagen,
                       url_compartida, destino, cuerpo)

    return https_fn.Response(html, status=200, headers={
        'Content-Type': 'text/html; charset=utf-8',
        # El CDN de Hosting cachea la respuesta: un enlace que se comparte en un
        # grupo lo abren muchos, y no tiene sentido pagar una invocación por cada
        # uno. 10 minutos basta para que un cambio de banner se vea pronto.
        'Cache-Control': 'public, max-age=600, s-maxage=600',
    })


# ─────────────────────────────────────────────────────────────────────────────
# Lectura de capturas de resultados (GT7) con Gemini
# ─────────────────────────────────────────────────────────────────────────────
# El modal «Asignar resultados» sube las capturas de la pantalla final de cada
# sala y aquí se convierten en filas (posición, piloto, coche, tiempo, estado,
# mejor vuelta). No guarda nada: el admin revisa y guarda en el modal.

_RESULTADOS_MAX_IMAGENES = 6
_RESULTADOS_MAX_BYTES = 4 * 1024 * 1024
_RESULTADOS_TIPOS = {'image/jpeg', 'image/png', 'image/webp'}

_RESULTADOS_SCHEMA = {
    'type': 'OBJECT',
    'properties': {
        'sala': {'type': 'STRING'},
        'filas': {
            'type': 'ARRAY',
            'items': {
                'type': 'OBJECT',
                'properties': {
                    'posicion': {'type': 'INTEGER'},
                    'piloto': {'type': 'STRING'},
                    'coche': {'type': 'STRING'},
                    'tiempo': {'type': 'STRING', 'description': 'Tal cual: tiempo total del líder, +diferencia, «N Vuelta(s)» o «No terminó»'},
                    'estado': {'type': 'STRING', 'enum': ['terminado', 'doblado', 'no_termino']},
                    'vueltasPerdidas': {'type': 'INTEGER'},
                    'penalizacion': {'type': 'STRING'},
                    'mejorVuelta': {'type': 'STRING'},
                },
                'required': ['posicion', 'piloto', 'coche', 'tiempo', 'estado', 'mejorVuelta'],
            },
        },
    },
    'required': ['filas'],
}


@https_fn.on_request(region='us-central1', secrets=['GEMINI_API_KEY'], timeout_sec=180, memory=options.MemoryOption.MB_512)
def extract_race_results(req: https_fn.Request) -> https_fn.Response:
    if req.method == 'OPTIONS':
        return https_fn.Response('', status=204, headers=_ROLE_CORS)
    if req.method != 'POST':
        return _role_json({'ok': False, 'error': 'Method not allowed'}, 405)

    auth_header = req.headers.get('Authorization', '')
    if not auth_header.startswith('Bearer '):
        return _role_json({'ok': False, 'error': 'Falta token de autorización'}, 401)
    try:
        caller_claims = fb_auth.verify_id_token(auth_header.split(' ', 1)[1])
    except Exception:
        return _role_json({'ok': False, 'error': 'Token inválido o expirado'}, 401)

    body = req.get_json(silent=True) or {}
    championship_id = (body.get('championshipId') or '').strip()
    imagenes = body.get('images') or []
    if not championship_id or not isinstance(imagenes, list) or not imagenes:
        return _role_json({'ok': False, 'error': 'Falta championshipId o images'}, 400)
    if len(imagenes) > _RESULTADOS_MAX_IMAGENES:
        return _role_json({'ok': False, 'error': f'Máximo {_RESULTADOS_MAX_IMAGENES} capturas por lectura'}, 400)

    db = fb_firestore.client()
    champ_snap = db.collection('championships').document(championship_id).get()
    if not champ_snap.exists:
        return _role_json({'ok': False, 'error': 'Campeonato no encontrado'}, 404)
    org_id = (champ_snap.to_dict() or {}).get('orgId')

    # Cargar resultados es cosa de dirección de liga (no de comisarios)
    caller_rank = _ROLE_RANK.get((caller_claims.get('orgs') or {}).get(org_id), 0)
    if not caller_claims.get('platformOwner') and caller_rank < _ROLE_RANK['director_liga']:
        return _role_json({'ok': False, 'error': 'Requiere rol de director de liga u organizador'}, 403)

    org_snap = db.collection('organizations').document(org_id).get() if org_id else None
    org = org_snap.to_dict() if org_snap and org_snap.exists else {}
    if not caller_claims.get('platformOwner') and not org.get('billingExempt') and not org.get('aiEnabled'):
        return _role_json({'ok': False, 'error': 'La lectura de capturas con IA es parte del plan Pro + IA.'}, 402)

    partes = []
    for img in imagenes:
        tipo = (img or {}).get('mimeType') or ''
        datos = (img or {}).get('data') or ''
        if tipo not in _RESULTADOS_TIPOS or not datos:
            return _role_json({'ok': False, 'error': 'Formato de imagen no admitido (usa JPG, PNG o WebP)'}, 400)
        if len(datos) * 3 // 4 > _RESULTADOS_MAX_BYTES:
            return _role_json({'ok': False, 'error': 'Alguna captura supera los 4 MB'}, 400)
        partes.append({'inlineData': {'mimeType': tipo, 'data': datos}})

    partes.append({'text': (
        'Son capturas de la pantalla de resultados de una carrera de Gran Turismo 7 (puede ser una sola '
        'sala repartida en varias pantallas). Extrae TODAS las filas visibles, tal cual aparecen, sin '
        'inventar ni corregir nombres de pilotos ni de coches. Si una fila aparece en dos capturas, '
        'inclúyela una sola vez. Ordena por posición.'
    )})

    api_key = os.environ.get('GEMINI_API_KEY', '')
    gemini_url = f'https://generativelanguage.googleapis.com/v1beta/models/{_GEMINI_MODEL}:generateContent'
    payload = json.dumps({
        'contents': [{'parts': partes}],
        'generationConfig': {'responseMimeType': 'application/json', 'responseSchema': _RESULTADOS_SCHEMA, 'temperature': 0},
    }).encode('utf-8')
    gemini_req = urllib.request.Request(gemini_url, data=payload, method='POST',
                                        headers={'Content-Type': 'application/json', 'x-goog-api-key': api_key})
    try:
        with urllib.request.urlopen(gemini_req, timeout=160) as resp:
            result = json.loads(resp.read().decode('utf-8'))
        texto = result['candidates'][0]['content']['parts'][0]['text']
        datos = json.loads(texto)
    except urllib.error.HTTPError as e:
        return _role_json({'ok': False, 'error': f'Error de Gemini ({e.code}): {e.read().decode("utf-8", errors="ignore")[:300]}'}, 502)
    except Exception as e:
        return _role_json({'ok': False, 'error': f'No se pudieron leer las capturas: {e}'}, 502)

    # Una fila por posición (si se solapan dos capturas, gana la primera)
    filas, vistas = [], set()
    for f in sorted(datos.get('filas') or [], key=lambda x: x.get('posicion') or 999):
        pos = f.get('posicion')
        if not isinstance(pos, int) or pos in vistas or not (f.get('piloto') or '').strip():
            continue
        vistas.add(pos)
        filas.append(f)
    return _role_json({'ok': True, 'sala': datos.get('sala') or '', 'filas': filas})
