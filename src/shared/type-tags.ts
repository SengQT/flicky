const TYPE_TAG_REGEX = /\[TYPE:((?:[^\]\\]|\\.)+)\]/g;
const TYPE_TAG_STRIP_REGEX = /\[TYPE:(?:[^\]\\]|\\.)*\]?/g;

export function parseTypeTags(responseText: string): string[] {
  return [...responseText.matchAll(TYPE_TAG_REGEX)].map((m) => m[1].replace(/\\(.)/g, '$1'));
}

export function stripTypeTags(responseText: string): string {
  return responseText.replace(TYPE_TAG_STRIP_REGEX, '').trim();
}
