/**
 * Puts what MagicPot's canvas hands over into the message box of KohakuTerrarium's page. The page
 * already takes dropped files, so they are dropped on its box. Nothing is ever sent.
 *
 * The window around the page posts `{ type: 'magicpot:composer-put', id, text, files }`. Every id
 * is answered with `{ type: 'magicpot:composer-result', id, status }`: `placed`, `failed`, or
 * `waiting` while there is no box, which one of the other two follows.
 */

// Runs in the page. It finds the box by the page's own marks, not by class names. One drop at a
// time: the page adds files to the list it last drew, so a second drop could replace the first.
const RUNTIME = String.raw`(() => {
  const AREA = '[data-test="v2-composer-area"]';
  const BOX = AREA + ' textarea[data-region-start]';
  const QUIET_MS = 2000;
  // Several large pictures may be decoded and drawn again before they show.
  const CONFIRM_MS = 10000;
  const STEP_MS = 50;
  let queue = [];
  let placing = false;
  let used = null;
  let telling = 0;

  const answer = (items, status) => {
    for (const { id } of items)
      window.parent.postMessage({ type: 'magicpot:composer-result', id, status }, '*');
  };
  const shown = (element) =>
    typeof element.checkVisibility !== 'function' || element.checkVisibility();
  // A disabled box drops files without a word, so it is as good as none.
  const findBox = () => {
    const open = Array.from(document.querySelectorAll(BOX))
      .filter((box) => !box.disabled && shown(box));
    return open.includes(used) ? used : open[0];
  };
  // How often a name stands alone in the box's surroundings: once for each attachment.
  const named = (root, name) => {
    const walker = document.createTreeWalker(root, 4);
    let count = 0;
    while (walker.nextNode()) if (walker.currentNode.nodeValue.trim() === name.trim()) count += 1;
    return count;
  };
  // The names a file may show under: the page draws a picture too large for it again, and calls it
  // ".jpg" when it had to become a JPEG (pictureFit.js).
  const namesOf = ({ name, type }) =>
    type.startsWith('image/') && type !== 'image/gif'
      ? [...new Set([name, name.replace(/(\.\w+)?$/, '.jpg')])]
      : [name];
  // Whether what is shown beyond what was there before has a place for every file, each its own.
  const allShown = (root, files, before) => {
    const fresh = new Map([...before].map(([name, count]) => [name, named(root, name) - count]));
    // Its own name comes first, so a file only takes the ".jpg" one when it has to.
    return files.every((file) => {
      const name = namesOf(file).find((candidate) => fresh.get(candidate) > 0);
      if (name === undefined) return false;
      fresh.set(name, fresh.get(name) - 1);
      return true;
    });
  };

  const place = async (box, items) => {
    const root = box.closest('[data-bottom-bar]') || box.closest(AREA);
    const text = items.map((item) => item.text).filter(Boolean).join('\n');
    const files = items.flatMap((item) => item.files);
    const before = new Map(files.flatMap(namesOf).map((name) => [name, named(root, name)]));
    if (files.length) {
      const data = new DataTransfer();
      for (const file of files) data.items.add(file);
      const drop = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data });
      // The page takes a drop by preventing its default.
      if (box.dispatchEvent(drop)) return false;
    }
    if (text) {
      const typed = box.value;
      box.value = typed && !typed.endsWith('\n') ? typed + '\n' + text : typed + text;
      box.dispatchEvent(new Event('input', { bubbles: true }));
    }
    // By the clock: a page that is not in front gets its timers late.
    const until = Date.now() + CONFIRM_MS;
    do {
      await new Promise((resolve) => setTimeout(resolve, STEP_MS));
      if (box.isConnected && box.value.includes(text) && allShown(root, files, before)) return true;
    } while (Date.now() < until);
    return false;
  };

  const flush = async () => {
    if (placing || !queue.length) return;
    const box = findBox();
    if (!box) {
      // The page may only be starting: the user hears of it when the box stays away.
      telling ||= setTimeout(() => {
        telling = 0;
        const untold = queue.filter((item) => !item.told);
        for (const item of untold) item.told = true;
        answer(untold, 'waiting');
      }, QUIET_MS);
      return;
    }
    clearTimeout(telling);
    telling = 0;
    const items = queue;
    queue = [];
    placing = true;
    let placed = false;
    try {
      placed = await place(box, items);
    } catch {
      // Answered as failed.
    }
    placing = false;
    answer(items, placed ? 'placed' : 'failed');
    void flush();
  };

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (event.source !== window.parent || data?.type !== 'magicpot:composer-put') return;
    const files = (Array.isArray(data.files) ? data.files : [])
      .filter((file) => file instanceof File);
    const text = typeof data.text === 'string' ? data.text : '';
    if (typeof data.id !== 'string' || (!files.length && !text)) return;
    queue.push({ id: data.id, text, files });
    void flush();
  });
  // Where several boxes are open, the one the user wrote in last.
  document.addEventListener('focusin', (event) => {
    if (event.target?.matches?.(BOX)) used = event.target;
  });
  new MutationObserver(() => {
    if (queue.length) void flush();
  }).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['disabled', 'style', 'class'],
  });
})();`

/**
 * The script to run in KohakuTerrarium's page, before or after the page's own. The page's policy
 * has to allow it (`'unsafe-inline'` or a nonce).
 */
export function ktPanelComposerScript(): string {
  return RUNTIME
}
