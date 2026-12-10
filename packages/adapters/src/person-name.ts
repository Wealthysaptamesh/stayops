/**
 * A person's name from the parts a channel sends. Some channels write a missing part as the word "null" or
 * "undefined" instead of leaving it out, which would otherwise end up in the guest's name, so those words are dropped.
 * Returns undefined when nothing is left.
 */
const PLACEHOLDER = /^(null|undefined)$/i;

export function personName(...parts: unknown[]): string | undefined {
  const words = parts
    .flatMap((part) => (typeof part === 'string' ? part.split(/\s+/) : []))
    .filter((word) => word && !PLACEHOLDER.test(word));
  return words.length ? words.join(' ') : undefined;
}
