/**
 * Mengonversi Markdown standar (**bold**, __bold__, #/##/### heading) ke format native WhatsApp
 * tanpa merusak isi di dalam blok kode ```...``` atau `...`.
 */
export function formatWhatsAppMarkdown(text = '') {
  const codeBlocks = [];
  let masked = String(text ?? '').replace(/```[\s\S]*?```|`[^`\n]+`/g, (match) => {
    const idx = codeBlocks.length;
    codeBlocks.push(match);
    return `@@WACODE_${idx}@@`;
  });

  // Heading Markdown (#, ##, ###, dst) -> *Heading*
  masked = masked.replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+)$/gm, (_m, title) => `*${title.trim()}*`);
  // **bold** atau __bold__ -> *bold*
  masked = masked.replace(/\*\*([^*\n]+)\*\*/g, '*$1*');
  masked = masked.replace(/__([^_\n]+)__/g, '*$1*');

  return masked
    .replace(/@@WACODE_(\d+)@@/g, (_m, idxStr) => codeBlocks[Number(idxStr)] ?? '')
    .trim();
}
