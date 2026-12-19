/**
 * Logo de GT7 Championships sobre la imagen de campeones.
 *
 * Se superpone después de generar, en lugar de pedírselo a la IA: un modelo
 * de imagen redibuja los logos con letras y formas deformadas.
 */
import sharp from 'sharp';
import { join } from 'node:path';

// __dirname es functions-node/lib una vez empaquetado con esbuild (CJS)
const LOGO = join(__dirname, '..', 'assets', 'logo.png');

/** @returns {Promise<{ mime, extension, datos: Buffer }>} JPG con el logo abajo a la derecha */
export async function ponerLogo(imagen) {
    const { width, height } = await sharp(imagen).metadata();
    const lado = Math.min(width, height);
    const margen = Math.round(lado * 0.025);
    const { data: logo, info } = await sharp(LOGO)
        .resize({ height: Math.round(lado * 0.16) })
        .png()
        .toBuffer({ resolveWithObject: true });
    const datos = await sharp(imagen)
        .composite([{ input: logo, left: width - info.width - margen, top: height - info.height - margen }])
        .jpeg({ quality: 92 })
        .toBuffer();
    return { mime: 'image/jpeg', extension: 'jpg', datos };
}
