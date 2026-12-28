// Playwright sends Secure session cookies over HTTP only on localhost.
export const qualityOrigin = 'http://localhost:3000';
export const chatOrigin =
  process.env.QUALITY_032 === 'true' && process.env.QUALITY_LANE === 'intake'
    ? qualityOrigin
    : 'http://127.0.0.1:3000';
