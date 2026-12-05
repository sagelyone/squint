// @ts-check

/** Chat client colours. Check against current Discord and Slack clients before each release. */
const THEMES = {
  dark: { background: '#2b2d31', muted: '#8e949c' },
  light: { background: '#ffffff', muted: '#6b6b6b' },
};

const SIZES = [16, 22, 32, 48];

/**
 * The Dark and Light panels, showing the emoji at each chat size.
 * @param {HTMLElement} root
 */
export function createPreview(root) {
  for (const panel of root.querySelectorAll('.theme')) {
    const theme = THEMES[/** @type {keyof THEMES} */ (panel.getAttribute('data-theme'))];
    const style = /** @type {HTMLElement} */ (panel).style;
    for (const [name, value] of Object.entries(theme)) style.setProperty(`--t-${name}`, value);
    const alone = /** @type {HTMLElement} */ (panel.querySelector('.alone'));
    for (const n of SIZES) {
      const figure = document.createElement('figure');
      const img = Object.assign(document.createElement('img'), { width: n, height: n, alt: '' });
      img.className = 'e';
      const caption = document.createElement('figcaption');
      caption.textContent = String(n);
      figure.append(img, caption);
      alone.append(figure);
    }
  }
  const imgs = /** @type {NodeListOf<HTMLImageElement>} */ (root.querySelectorAll('img.e'));

  return {
    /** @param {string} url object URL of the emoji */
    setSource(url) {
      for (const img of imgs) if (img.src !== url) img.src = url;
    },
    clear() {
      for (const img of imgs) img.removeAttribute('src');
    },
  };
}
