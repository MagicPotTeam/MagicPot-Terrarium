/**
 * The rich text editor of KohakuTerrarium's page loads its code from unpkg.com, and the panel runs
 * no script from elsewhere (preload/subFrame.ts). Where its box would stay empty, this says so. The
 * editor changes nothing while it has not loaded, so the file keeps what it has, and the button
 * beside its name goes back to the source.
 *
 * To be taken out when the editor's files come with MagicPot.
 */
const RUNTIME = `(() => {
  // The box of the editor, told by the text size that the page gives it.
  const BOX = 'div[style*="--kt-editor-text"]';
  const WORDS = '富文本编辑在 MagicPot 里暂时用不了，请用源码编辑。\\nRich text editing is not available in MagicPot yet. Please edit the source.';
  const tell = (box) => {
    if (box.firstChild) return;
    const note = document.createElement('p');
    note.setAttribute('role', 'status');
    note.setAttribute('data-magicpot', 'no-rich-editor');
    note.style.cssText = 'padding: 16px; white-space: pre-line; opacity: 0.8';
    note.textContent = WORDS;
    box.append(note);
  };
  new MutationObserver((changes) => {
    for (const change of changes)
      for (const node of change.addedNodes) {
        if (node.nodeType !== 1) continue;
        for (const box of node.matches(BOX) ? [node] : node.querySelectorAll(BOX)) tell(box);
      }
  }).observe(document, { childList: true, subtree: true });
})();`

export function ktPanelRichEditorScript(): string {
  return RUNTIME
}
