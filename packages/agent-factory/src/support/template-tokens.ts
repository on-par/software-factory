export interface TemplateToken {
  start: number;
  end: number;
  name: string;
}

function isBrace(char: string | undefined): boolean {
  return char === '{' || char === '}';
}

export function templateTokens(text: string): TemplateToken[] {
  const tokens: TemplateToken[] = [];
  let from = 0;
  for (;;) {
    const open = text.indexOf('{{', from);
    if (open < 0) return tokens;
    let end = open + 2;
    while (end < text.length && !isBrace(text[end])) end += 1;
    if (text.startsWith('}}', end)) {
      tokens.push({ start: open, end: end + 2, name: text.slice(open + 2, end).trim() });
      from = end + 2;
    } else {
      from = end > open + 2 ? end : open + 1;
    }
  }
}

export function replaceTemplateTokens(text: string, replace: (token: TemplateToken) => string): string {
  let out = '';
  let last = 0;
  for (const token of templateTokens(text)) {
    out += text.slice(last, token.start) + replace(token);
    last = token.end;
  }
  return out + text.slice(last);
}
