const tokenPattern = /\s+|--(?=\s|$)[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|\\[\s\S]|[^'\\])*'|"(?:""|\\[\s\S]|[^"\\])*"|`(?:``|[^`\\])*`|[A-Za-z_$][\w$]*|:=|[^\s]/gy;
const identifier = /^[A-Z_$][\w$]*$/;
const sideEffectFunctions = new Set([
  'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS',
  'SERVICE_GET_READ_LOCKS', 'SERVICE_GET_WRITE_LOCKS', 'SERVICE_RELEASE_LOCKS',
  'SET_CONFIG', 'NEXTVAL', 'SETVAL', 'REFLECT', 'JAVA_METHOD',
]);
const planModes = new Set(['CODEGEN', 'COST', 'EXTENDED', 'FORMATTED', 'LOGICAL', 'PHYSICAL', 'VERBOSE']);

function sqlTokens(sql: string): string[] | undefined {
  const tokens: string[] = [];
  tokenPattern.lastIndex = 0;
  for (const match of sql.matchAll(tokenPattern)) {
    const token = match[0];
    if (token === "'" || token === '"' || token === '`') return;
    if (token.startsWith('/*')) {
      if (/^\/\*(?:!|M!)/i.test(token) || token.slice(2, -2).includes('/*')
        || (token.startsWith('/*+') && /\bSET_VAR\b/i.test(token))) return;
      continue;
    }
    if (/^(?:\s|--(?=\s|$)|#)/.test(token)) continue;
    if (token === '/' && sql[match.index + 1] === '*') return;
    if (tokens.at(-1) === ';') return;
    tokens.push(token.startsWith("'") ? "'" : token.toUpperCase());
  }
  if (tokens.at(-1) === ';') tokens.pop();
  return tokens;
}

function afterParentheses(tokens: readonly string[], start: number): number {
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index] === '(') depth += 1;
    else if (tokens[index] === ')' && --depth === 0) return index + 1;
  }
  return tokens.length;
}

function isQuotedIdentifier(token: string): boolean {
  return token.startsWith('`') || token.startsWith('"');
}

function selectStart(tokens: readonly string[], start: number): number {
  if (tokens[start] !== 'WITH') return start;
  let index = start + (tokens[start + 1] === 'RECURSIVE' ? 2 : 1);
  for (;;) {
    const name = tokens[index] ?? '';
    if (!(identifier.test(name) || isQuotedIdentifier(name))) return -1;
    index += 1;
    if (tokens[index] === '(') index = afterParentheses(tokens, index);
    if (tokens[index] !== 'AS' || tokens[index + 1] !== '('
      || tokens[selectStart(tokens, index + 2)] !== 'SELECT') return -1;
    index = afterParentheses(tokens, index + 1);
    if (tokens[index] !== ',') return index;
    index += 1;
  }
}

export function isSessionReadOnly(sql: string): boolean {
  const tokens = sqlTokens(sql);
  if (!tokens || tokens.length < 2) return false;
  const first = tokens[0];
  const select = first === 'SELECT' || first === 'WITH';
  if (select) {
    if (tokens[selectStart(tokens, 0)] !== 'SELECT') return false;
  } else if (!['EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC'].includes(first)) {
    return false;
  } else if (first === 'EXPLAIN') {
    let query = planModes.has(tokens[1]) ? 2 : 1;
    if (tokens[query] === 'FORMAT' && tokens[query + 1] === '=') query += 3;
    if (tokens[query] === 'WITH' && tokens[selectStart(tokens, query)] !== 'SELECT') return false;
  }
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    if (token === '(') depth += 1;
    else if (token === ')' && --depth < 0) return false;
    if (token === ':=' || token === 'INTO' || token === 'PROCEDURE' || token === 'SQL_CALC_FOUND_ROWS'
      || (token === 'ANALYZE' && !select)
      || (token === 'FOR' && (next === 'UPDATE' || next === 'SHARE'))
      || (token === 'LOCK' && next === 'IN') || (token === 'NEXT' && next === 'VALUE')
      || (token === 'USING' && (next === "'" || next?.startsWith('"')))) return false;
    if (next === '(') {
      const name = isQuotedIdentifier(token) ? token.slice(1, -1) : token;
      if (sideEffectFunctions.has(name) || (name === 'LAST_INSERT_ID' && tokens[index + 2] !== ')')) return false;
    }
  }
  return depth === 0;
}
