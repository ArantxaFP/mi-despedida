const esLocal =
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1';

export const configuracionTurnstile = {

    // Clave pública de Cloudflare según el entorno local o prod netlify y render
    siteKey: esLocal
        ? '0x4AAAAAAGvIbr72xZWX2ydy' // SITE_KEY_DESARROLLO
        : '0x4AAAAAAGvIETHuXDfyTQX0' // SITE_KEY_PRODUCCION

};


// Comprobación temporal con logs de la configuración de Turnstile
// console.log('Turnstile - Hostname:', window.location.hostname);
// console.log('Turnstile - Entorno:', esLocal ? 'DESARROLLO' : 'PRODUCCIÓN');
// console.log('Turnstile - Site Key:', configuracionTurnstile.siteKey);

