// A stock config on purpose: the fidelity test shares this app exactly as a developer would, without
// Localians-specific settings. LOCALIANS_FIDELITY_ALLOWED_DEV_ORIGINS lets the test check the documented fix.
const allowed = process.env.LOCALIANS_FIDELITY_ALLOWED_DEV_ORIGINS;

const distDir = process.env.LOCALIANS_FIDELITY_DIST_DIR;

/** @type {import('next').NextConfig} */
export default { ...(allowed ? { allowedDevOrigins: allowed.split(",") } : {}), ...(distDir ? { distDir } : {}) };
