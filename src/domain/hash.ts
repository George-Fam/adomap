// 32-bit FNV-1a hex digest.
export function hashText(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

// Concatenates forward and reversed 32-bit FNV-1a hashes to reduce collisions.
export function hashScope(text: string): string {
  return hashText(text) + hashText([...text].reverse().join(''));
}
