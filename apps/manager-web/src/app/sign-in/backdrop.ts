/**
 * The sign-in page's colours. The page, the moving gradient and the soft glow behind the text all use them.
 * Kept in this small file so the page can read them without loading the gradient's WebGL code.
 */
export const BACKDROP = '#f4f3ee';
/** The same colour as space-separated RGB channels, for CSS gradients with transparency. */
export const BACKDROP_RGB = '244 243 238';
export const NAVY = '#00171f';
export const CHARCOAL = '#333533';

/**
 * A still CSS version of the gradient: shown before WebGL starts, and kept when WebGL is unavailable, data saver is on,
 * or the gradient fails to start.
 */
export const BACKDROP_FALLBACK = [
  `radial-gradient(ellipse 40% 60% at 100% 50%, ${BACKDROP} 0%, rgb(244 243 238 / 0) 75%)`,
  `radial-gradient(ellipse 45% 45% at 20% 96%, rgb(51 53 51 / 0.9) 0%, rgb(51 53 51 / 0) 70%)`,
  `radial-gradient(ellipse 65% 60% at 52% 4%, ${NAVY} 0%, rgb(0 23 31 / 0) 75%)`,
  `radial-gradient(ellipse 45% 55% at 10% 44%, rgb(0 23 31 / 0.85) 0%, rgb(0 23 31 / 0) 75%)`,
  `radial-gradient(ellipse 40% 40% at 52% 80%, rgb(0 23 31 / 0.6) 0%, rgb(0 23 31 / 0) 75%)`,
  BACKDROP,
].join(', ');
