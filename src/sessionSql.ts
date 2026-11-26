const tokenPattern = /\s+|--(?=\s|$)[^\r\n]*|#[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'\\])*'|"(?:""|[^"\\])*"|`(?:``|[^`\\])*`|[A-Za-z_$][\w$]*|:=|[^\s]/gy;
const identifier = /^[A-Z_$][\w$]*$/;
const readOnlyFunctions = new Set([
  'ABS', 'AVG', 'CAST', 'CEIL', 'COALESCE', 'CONCAT', 'COUNT', 'DATE', 'DATE_ADD',
  'DATE_FORMAT', 'DATEDIFF', 'EXTRACT', 'FIRST_VALUE', 'FLOOR', 'GREATEST', 'IF',
  'IFNULL', 'LAG', 'LAST_VALUE', 'LEAD', 'LEAST', 'LENGTH', 'LOWER', 'MAX', 'MIN',
  'NULLIF', 'RANK', 'REPLACE', 'ROUND', 'ROW_NUMBER', 'SUBSTR', 'SUBSTRING',
  'SUM', 'TRIM', 'UPPER',
]);
const clauses = new Set([
  'ALL', 'AND', 'AS', 'BY', 'DISTINCT', 'ELSE', 'EXISTS', 'FILTER', 'FROM', 'HAVING',
  'IN', 'JOIN', 'LATERAL', 'NOT', 'ON', 'OR', 'OVER', 'SELECT', 'THEN', 'UNION', 'WHEN', 'WHERE',
]);
const planModes = new Set(['CODEGEN', 'COST', 'EXTENDED', 'FORMATTED', 'LOGICAL', 'PHYSICAL', 'VERBOSE']);

function sqlTokens(sql: string): string[] | undefined {
  const tokens: string[] = [];
  tokenPattern.lastIndex = 0;
  for (const match of sql.matchAll(tokenPattern)) {
    const token = match[0];
    if (/^\/\*(?:!|M!|\+)/i.test(token) || token === "'" || token === '"' || token === '`'
      || (token.startsWith('/*') && token.slice(2, -2).includes('/*'))) return;
    if (/^(?:\s|--(?=\s|$)|#|\/\*[\s\S]*\*\/$)/.test(token)) continue;
    if (token === '/' && sql[match.index + 1] === '*') return;
    if (tokens.at(-1) === ';') return;
    tokens.push(token.startsWith('`') || token.startsWith('"') ? '`'
      : token.startsWith("'") ? "'" : token.toUpperCase());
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

function selectStart(tokens: readonly string[], start: number, cteNames: Set<number>): number {
  if (tokens[start] !== 'WITH') return start;
  let index = start + (tokens[start + 1] === 'RECURSIVE' ? 2 : 1);
  for (;;) {
    if (!(identifier.test(tokens[index] ?? '') || tokens[index] === '`')) return -1;
    cteNames.add(index);
    index += 1;
    if (tokens[index] === '(') index = afterParentheses(tokens, index);
    if (tokens[index] !== 'AS' || tokens[index + 1] !== '('
      || tokens[selectStart(tokens, index + 2, cteNames)] !== 'SELECT') return -1;
    index = afterParentheses(tokens, index + 1);
    if (tokens[index] !== ',') return index;
    index += 1;
  }
}

export function isSessionReadOnly(sql: string): boolean {
  const tokens = sqlTokens(sql);
  if (!tokens || tokens.length < 2) return false;
  const cteNames = new Set<number>();
  const first = tokens[0];
  const select = first === 'SELECT' || first === 'WITH';
  if (select) {
    if (tokens[selectStart(tokens, 0, cteNames)] !== 'SELECT') return false;
  } else if (!['EXPLAIN', 'SHOW', 'DESCRIBE', 'DESC'].includes(first)) {
    return false;
  } else if (first === 'EXPLAIN') {
    const query = planModes.has(tokens[1]) ? 2 : 1;
    if (tokens[query] === 'WITH' && tokens[selectStart(tokens, query, cteNames)] !== 'SELECT') return false;
  }
  let depth = 0;
  for (const [index, token] of tokens.entries()) {
    const next = tokens[index + 1];
    if (token === '(') depth += 1;
    else if (token === ')' && --depth < 0) return false;
    if (token === ':=' || token === 'INTO' || token === 'PROCEDURE' || token === 'SQL_CALC_FOUND_ROWS'
      || (token === 'ANALYZE' && !select)
      || (token === 'FOR' && (next === 'UPDATE' || next === 'SHARE'))
      || (token === 'LOCK' && next === 'IN') || (token === 'NEXT' && next === 'VALUE')) return false;
    if (next === '(' && (identifier.test(token) || token === '`')
      && !cteNames.has(index) && !clauses.has(token)
      && (!readOnlyFunctions.has(token) || tokens[index - 1] === '.')) return false;
  }
  return depth === 0;
}
