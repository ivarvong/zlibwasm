// As much of a JavaScript parser as lib/ and tools/ need: where each expression and statement starts and ends,
// for tests/branches.js, which counts the decisions, and for tests/mutate.js, which turns them round.
//
// A node is { type, start, end, kids } and what is of interest for its type: `op` of an operator, `name` of a
// function, and test, body, left, right and so on, which are among the kids too. What it does not know it refuses.

const TOKEN = /(?<blank>(?:\s|\/\/.*|\/\*[^]*?\*\/)+)|(?<text>'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*")|(?<number>(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:e\d+)?)n?)|(?<word>#?[\p{L}_$][\w$]*)|(?<sign>>>>=|\.\.\.|===|!==|\*\*=|<<=|>>=|>>>|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|&&|\|\||\?\?|\?\.(?!\d)|\+\+|--|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|\*\*|[{}()[\];,<>+\-*\/%&|^!~?:=.@`])/uy;
const REGEXP = /\/(?:[^\/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[a-z]*/y;
const POWER = Object.fromEntries([['??'], ['||'], ['&&'], ['|'], ['^'], ['&'], ['===', '!==', '==', '!='], ['<', '>', '<=', '>=', 'in', 'instanceof'], ['<<', '>>', '>>>'], ['+', '-'], ['*', '/', '%'], ['**']].flatMap((ops, i) => ops.map((op) => [op, i + 1])));
const ASSIGN = /^(?:[+\-*\/%&|^]|\*\*|<<|>>|>>>|&&|\|\||\?\?)?=$/, UNARY = /^([!~+\-]|\+\+|--|typeof|void|delete|await)$/;

/** @returns {any} */
export function parse(text) {
  let at = 0, t, last = 0; // the token at hand, and where the one before it ended
  const fail = (what = t.text) => { throw new SyntaxError(`line ${text.slice(0, t.start).split('\n').length}: ${what} is not expected here`); };
  const scan = () => {
    for (let line = false; ;) {
      if (at === text.length) { t = { start: at, end: at, text: '', kind: 'end', line }; return; }
      TOKEN.lastIndex = at;
      const m = TOKEN.exec(text);
      if (!m) { t = { start: at }; fail(text[at]); }
      at = TOKEN.lastIndex;
      if (m.groups.blank) { line ||= m[0].includes('\n'); continue; }
      const { text: string, number, word } = m.groups;
      t = { start: m.index, end: at, text: m[0], kind: string ? 'text' : number ? 'number' : word ? 'word' : 'sign', line };
      return;
    }
  };
  const next = () => { const was = t; last = t.end; scan(); return was; };
  const is = (what) => t.text === what && t.kind !== 'text', take = (what) => (is(what) ? next() : undefined), need = (what) => take(what) ?? fail();
  const node = (type, start, kids, more) => ({ type, start, end: last, kids: kids.filter(Boolean), ...more });
  const list = (close, item) => { const items = []; while (!is(close)) { if (!is(',')) items.push(item()); if (!is(close)) need(','); } need(close); return items; };

  // ---- expressions
  /** what stands left of a `=`, or among parameters: `x = 1` in there is a default value */
  const pattern = (n) => {
    if (n.type === 'assign') { if (n.op !== '=') fail(); Object.assign(n, { type: 'default', left: pattern(n.left) }); }
    else if (/^(object|array|spread|property)$/.test(n.type)) n.kids.forEach(pattern);
    return n;
  };
  const func = (start, name, params, more) => { // from its body on
    const body = is('{') ? block() : assignment();
    return node('function', start, [...params, body], { name, params, body, ...more });
  };
  const params = () => { need('('); return list(')', spread).map(pattern); };
  const spread = () => { const { start } = t; if (!take('...')) return assignment(); const of = assignment(); return node('spread', start, [of]); };
  const key = () => { if (take('[')) { const k = expression(); need(']'); return k; } const k = next(); if (k.kind === 'sign') fail(); return node(k.kind === 'word' ? 'name' : 'literal', k.start, [], { text: k.text }); };
  /** a method or accessor from its modifiers on, or else its key alone */
  const member = (start) => {
    let modifier = '';
    while (/^(async|get|set|static|\*)$/.test(t.text) && t.kind !== 'text') { const was = next(); if (is('(')) return { method: func(start, `${modifier}${was.text}`, params()) }; if (/^[,:=}]$/.test(t.text)) return { key: node('name', was.start, [], { text: was.text }) }; modifier += `${was.text} `; if (is('{')) return { block: true }; }
    const k = key();
    if (is('(')) return { method: func(start, `${modifier}${k.text}`, params()) };
    return { key: k };
  };
  const property = () => {
    const { start } = t;
    if (is('...')) return spread();
    const { method, key: k } = member(start);
    if (method) return method;
    if (take(':')) { const value = assignment(); return node('property', start, [value]); }
    if (take('=')) { const right = assignment(); return node('default', start, [k, right], { left: k, right, op: '=' }); }
    return node('property', start, [k]);
  };
  const template = () => {
    const { start } = t, kids = [];
    for (at = start + 1; text[at] !== '`';) {
      if (text[at] === '\\') at += 2;
      else if (text.startsWith('${', at)) { at += 2; scan(); kids.push(expression()); if (!is('}')) fail(); at = t.end; }
      else at++;
    }
    last = ++at;
    scan();
    return node('template', start, kids);
  };
  const primary = () => {
    const { start, kind, text: word } = t;
    if (is('/') || is('/=')) { REGEXP.lastIndex = start; if (!REGEXP.test(text)) fail(); last = at = REGEXP.lastIndex; scan(); return node('regexp', start, []); }
    if (is('`')) return template();
    if (take('(')) {
      const items = list(')', spread);
      if (is('=>') && !t.line) { next(); return func(start, '=>', items.map(pattern)); }
      if (items.length > 1) return node('sequence', start, items);
      return node('parens', start, items, { inner: items[0] });
    }
    if (take('[')) return node('array', start, list(']', spread));
    if (take('{')) return node('object', start, list('}', property));
    if (kind === 'text' || kind === 'number') { next(); return node('literal', start, []); }
    if (kind !== 'word') fail();
    next();
    if (word === 'function' || (word === 'async' && is('function') && next())) { const star = take('*') ? '*' : '', name = is('(') ? '' : next().text; return func(start, `${name}${star}`, params(), { declared: true }); }
    if (word === 'class') return classBody(start);
    if (word === 'new') { const callee = chain(primary(), true), args = take('(') ? list(')', spread) : []; return node('new', start, [callee, ...args], { callee, args }); }
    if (word === 'async' && !t.line) {
      if (is('(')) { const items = params(); if (take('=>')) return func(start, 'async =>', items); fail(); }
      if (t.kind === 'word') { const one = primary(); need('=>'); return func(start, 'async =>', [one]); }
    }
    const name = node('name', start, [], { text: word });
    return is('=>') ? (next(), func(start, '=>', [name])) : name;
  };
  const chain = (left, callee = false) => {
    for (;;) {
      const { start } = left;
      if (take('.')) { const name = next().text; left = node('member', start, [left], { object: left, name }); }
      else if (is('?.')) { const { start: dot } = next(); let kids = []; if (take('[')) { kids = [expression()]; need(']'); } else if (is('(') && left.type === 'name') { next(); kids = list(')', spread); } else if (t.kind === 'word') next(); else fail(); left = node('optional', start, [left, ...kids], { object: left, dot }); }
      else if (take('[')) { const index = expression(); need(']'); left = node('member', start, [left, index], { object: left }); }
      else if (is('(') && !callee) { next(); const args = list(')', spread); left = node('call', start, [left, ...args], { callee: left, args }); }
      else if (is('`')) fail();
      else return left;
    }
  };
  const unary = () => {
    const { start } = t;
    if (t.kind !== 'text' && UNARY.test(t.text)) { const op = next().text, right = unary(); return node(op === 'await' ? 'await' : 'unary', start, [right], { op, right }); }
    const left = chain(primary());
    if ((is('++') || is('--')) && !t.line) { const op = next().text; return node('unary', start, [left], { op, left }); }
    return left;
  };
  const binary = (least) => {
    let left = unary();
    for (let power; t.kind !== 'text' && (power = POWER[t.text]) >= least;) {
      const op = next(), right = binary(op.text === '**' ? power : power + 1);
      left = node(/^(&&|\|\||\?\?)$/.test(op.text) ? 'logical' : 'binary', left.start, [left, right], { op: op.text, at: op.start, left, right });
    }
    return left;
  };
  const assignment = () => {
    const { start } = t;
    if (is('yield')) { next(); const star = take('*'), of = /^[)\]};,]?$/.test(t.text) ? undefined : assignment(); return node('yield', start, [of], { star }); }
    const left = binary(1);
    if (take('?')) { const yes = assignment(); need(':'); const no = assignment(); return node('ternary', start, [left, yes, no], { test: left, yes, no }); }
    if (t.kind === 'sign' && ASSIGN.test(t.text)) {
      const op = next(), right = assignment();
      return node('assign', start, [op.text === '=' ? pattern(left) : left, right], { op: op.text, at: op.start, left, right });
    }
    return left;
  };
  const expression = () => { const { start } = t, items = [assignment()]; while (take(',')) items.push(assignment()); return items.length > 1 ? node('sequence', start, items) : items[0]; };

  // ---- statements
  const classBody = (start) => {
    const name = is('{') || is('extends') ? '' : next().text, kids = [], base = take('extends') ? chain(primary()) : undefined;
    need('{');
    while (!take('}')) {
      if (take(';')) continue;
      const { start: from } = t, { method, block: blank, key: k } = member(from);
      if (blank) kids.push(node('static', from, [block()]));
      else if (method) kids.push(method);
      else { const value = take('=') ? assignment() : undefined; end(); kids.push(node('field', from, [k, value])); }
    }
    return node('class', start, [base, ...kids], { name });
  };
  const end = () => { if (!take(';') && !is('}') && !t.line && t.kind !== 'end') fail(); };
  const block = () => { const { start } = need('{'), kids = []; while (!is('}')) kids.push(statement()); next(); return node('block', start, kids); };
  const declaration = () => { // without the semicolon
    const { start } = next(), kids = [];
    do { const left = pattern(primary()), right = take('=') ? assignment() : undefined; kids.push(node('declare', left.start, [left, right], { left, right })); } while (take(','));
    return node('var', start, kids);
  };
  const statement = () => {
    const { start, text: word, kind } = t;
    if (is('{')) return block();
    if (take(';')) return node('empty', start, []);
    const plain = (more) => { const e = expression(); end(); return node('expression', start, [e], more); };
    if (kind !== 'word') return plain();
    switch (word) {
      case 'const': case 'let': { const v = declaration(); end(); return node('var', start, v.kids); }
      case 'if': { next(); need('('); const test = expression(); need(')'); const yes = statement(), no = take('else') ? statement() : undefined; return node('if', start, [test, yes, no], { test, yes, no }); }
      case 'while': { next(); need('('); const test = expression(); need(')'); const body = statement(); return node('loop', start, [test, body], { test, body }); }
      case 'do': { next(); const body = statement(); need('while'); need('('); const test = expression(); need(')'); take(';'); return node('loop', start, [body, test], { test, body, first: true }); }
      case 'for': {
        next(); const waits = take('await'); need('(');
        const init = is(';') ? undefined : /^(const|let)$/.test(t.text) ? declaration() : expression();
        if (take('of') || take('in')) { const over = expression(); need(')'); const body = statement(); return node('loop', start, [init, over, body], { over, body, waits }); }
        need(';'); const test = is(';') ? undefined : expression(); need(';');
        const step = is(')') ? undefined : expression(); need(')'); const body = statement();
        return node('loop', start, [init, test, step, body], { test, body });
      }
      case 'try': {
        next(); const body = block();
        let handler, after, name;
        if (take('catch')) { if (take('(')) { name = primary(); need(')'); } handler = block(); }
        if (take('finally')) after = block();
        return node('try', start, [body, name, handler, after], { body, handler, after });
      }
      case 'return': case 'throw': { next(); const value = is(';') || is('}') || t.line ? undefined : expression(); end(); return node(word, start, [value], { value }); }
      case 'break': case 'continue': next(); end(); return node(word, start, []);
      case 'import': while (!take(';')) next(); return node('import', start, []);
      case 'export': {
        next(); take('default');
        if (is('{')) { while (!take(';')) next(); return node('import', start, []); }
        return node('export', start, [statement()]);
      }
      case 'function': case 'class': { const e = primary(); return node('expression', start, [e]); }
      case 'async': { const e = expression(); if (!e.declared) end(); return node('expression', start, [e]); }
      default: return plain();
    }
  };
  scan();
  const kids = [];
  while (t.kind !== 'end') kids.push(statement());
  return node('program', 0, kids);
}

// ---- what is decided, and where -------------------------------------------------------------

const COMPARES = /^([!=]==?|[<>]=?|in|instanceof)$/, NOT = /^!$/, BOTH = /^(&&|\|\|)$/;
const is = (n, type, op) => n.type === type && (!op || op.test(n.op));
/** without the parentheses around it */
export const bare = (n) => (n.type === 'parens' ? bare(n.inner) : n);

/**
 * Every decision in the source, from outside to inside, as { id: 'line:column', kind, code, where, node, ways }. A kind is one of
 *   condition  of an if, a loop or a ?:, or a comparison, a ! and an && or || that stands for a value; `parts` are the
 *              nodes it is made of, and `answer(values)` what comes of them, where an undefined one is not known;
 *   choice     the same for an && or || that is not about yes or no: `answer` is the number of the part whose value it has
 *   function   which is called; loop, which has rounds or none; least, a Math.min or max
 *   default    a default value; optional, a ?.; nullish, a ?? or ??=: whether there was something
 *   try        in which something is thrown or not; await, of what is fulfilled or rejected
 */
export function decisions(text) {
  const found = [], starts = [0, ...Array.from(text.matchAll(/\n/g), (m) => m.index + 1)];
  const place = (at) => { const line = starts.findLastIndex((s) => s <= at); return `${line + 1}:${at - starts[line] + 1}`; };
  const add = (kind, node, where, ways, { at = node.start, code = text.slice(node.start, node.end), ...more } = {}) => {
    found.push({ id: place(at), kind, node, where, ways, code: code.replace(/\s+/g, ' ').trim(), at, ...more });
  };
  const condition = (node, where, value = false) => {
    const parts = [], tree = (n) => { // [yes or no, the part that said so last]
      n = bare(n);
      if (is(n, 'unary', NOT)) { const not = tree(n.right); return (v) => { const [x, by] = not(v); return [x === undefined ? x : !x, by]; }; }
      if (!is(n, 'logical', BOTH)) { const i = parts.push(n) - 1; return (v) => [v[i], i]; }
      const a = tree(n.left), b = tree(n.right), ends = n.op === '||';
      return (v) => { const x = a(v), y = x[0] === ends ? x : b(v); return x[0] !== undefined ? y : [y[0] === ends ? ends : undefined]; };
    }, says = tree(node), last = parts.at(-1), yesOrNo = !value || is(last, 'binary', COMPARES) || is(last, 'unary', NOT) || (is(last, 'call') && /^(test|has|includes|is[A-Z]\w*)$/.test(last.callee.name));
    const answer = (v) => says(v)[yesOrNo ? 0 : 1], every = Array.from({ length: 2 ** parts.length }, (_, k) => parts.map((_, i) => Boolean(k >> i & 1)));
    add(yesOrNo ? 'condition' : 'choice', node, where, yesOrNo ? ['yes', 'no'] : [...new Set(every.map(answer))].sort(), { parts, answer, places: parts.map((part) => place(part.start)), matters: parts.map((_, i) => every.some((v) => answer(v) !== answer(v.with(i, !v[i])))) });
    for (const part of parts) for (const kid of is(part, 'binary', COMPARES) ? part.kids : [part]) visit(kid, where);
  };
  /** `fn` is the function whose parameters these are, if they are parameters */
  const visit = (node, where, fn) => {
    const inside = (kids, name = where) => kids.forEach((kid) => kid && visit(kid, name, fn));
    switch (node.type) {
      case 'if': case 'ternary': condition(node.test, where); inside([node.yes, node.no]); return;
      case 'loop':
        if (node.test || node.over) add('loop', node, where, node.first ? ['once', 'again'] : ['no round', 'rounds'], { code: node.first ? 'do' : text.slice(node.start, node.body.start) });
        if (node.test) condition(node.test, where);
        inside(node.kids.filter((kid) => kid !== node.test));
        return;
      case 'function': {
        const name = /^$|=>$/.test(node.name) ? where : node.name;
        add('function', node, name, ['called'], { code: text.slice(node.start, node.body.start) || node.name });
        node.params.forEach((param) => visit(param, name, node));
        visit(node.body, name);
        return;
      }
      case 'class': inside(node.kids, node.name); return;
      case 'declare': node.kids.forEach((kid) => visit(kid, where, kid === node.left ? node : undefined)); return;
      case 'default': add('default', node, where, ['used', 'given'], { holder: fn }); inside([node.left, node.right]); return;
      case 'optional': add('optional', node, where, ['nothing', 'something'], { at: node.dot }); break;
      case 'try': add('try', node, where, ['throws', 'goes well'], { code: 'try' }); break;
      case 'await': add('await', node, where, ['fulfilled', 'rejected']); break;
      case 'logical': case 'unary': case 'binary': case 'assign':
        if (is(node, 'logical', BOTH) || is(node, 'unary', NOT) || is(node, 'binary', COMPARES)) { condition(node, where, is(node, 'logical')); return; }
        if (is(node, 'logical') || is(node, 'assign', /^\?\?=$/)) add('nullish', node, where, ['nothing', 'something'], { at: node.at });
        break;
      case 'call': if (/^Math\.(min|max)$/.test(text.slice(node.callee.start, node.callee.end))) add('least', node, where, ['first', 'second']);
    }
    inside(node.kids);
  };
  visit(parse(text), '');
  return found;
}

/** How many counters a decision has: one for each way, or for each combination of parts that say yes, no or nothing. */
export const slots = ({ parts, ways }) => (parts?.length > 1 ? 3 ** parts.length : ways.length);

/**
 * The same program with counters: $c[i]++ from `first` on, in the order of `decisions`. The second one of a default, a ??= and
 * a try counts how often it was reached. $answer, $begin, $part, $parts, $thing, $promise, $least and $regexp are in tests/branches.js.
 */
export function instrument(text, first, file) {
  const inserts = [], add = (at, what, end = false) => inserts.push([at, end ? 0 : 1, end ? -inserts.length : inserts.length, what]);
  const wrap = (node, before, after) => { add(node.start, before); add(node.end, after, true); };
  // `decisions` goes from outside to inside, but the parts of a condition can be conditions, and share their place with others
  for (const { kind, node, parts, holder, slot } of numbered(decisions(text), first)) {
    const count = (i) => `$c[${slot + i}]++`, counting = (n, i) => wrap(n, `(${count(i)}, `, ')');
    if (parts?.length === 1) wrap(node, `$answer(${slot}, `, ')');
    else if (parts) { wrap(node, `$parts(${slot}, ($begin(), `, '))'); parts.forEach((part, i) => wrap(part, `$part(${3 ** i}, `, ')')); }
    else if (kind === 'function') { if (node.body.type === 'block') add(node.body.start + 1, ` ${count(0)};`); else counting(node.body, 0); }
    else if (kind === 'loop') { const k = `$k${slot}`, once = node.first ? 1 : 0; wrap(node, `{ let ${k} = 0; `, ` if (${k} === ${once}) ${count(0)}; }`); wrap(node.body, `{ if (${k}++ === ${once}) ${count(1)}; `, ' }'); }
    else if (kind === 'default') { counting(node.right, 0); if (holder.type === 'declare') counting(holder.right, 1); else if (holder.body.type === 'block') add(holder.body.start + 1, ` ${count(1)};`); else counting(holder.body, 1); }
    else if (kind === 'optional') wrap(node.object, `$thing(${slot}, `, ')');
    else if (kind === 'nullish' && node.type === 'logical') wrap(node.left, `$thing(${slot}, `, ')');
    else if (kind === 'nullish') { counting(node, 1); counting(node.right, 0); }
    else if (kind === 'await') wrap(node.right, `$promise(${slot}, `, ')');
    else if (kind === 'least') wrap(node.callee, `$least(${slot}, `, ')');
    else if (kind === 'try') { add(node.body.start + 1, ` ${count(1)};`); if (node.handler) add(node.handler.start + 1, ` ${count(0)};`); else add(node.body.end, ` catch ($error) { ${count(0)}; throw $error; }`, true); }
  }
  (function visit(node) {
    if (node.type === 'regexp' || (node.type === 'new' && node.callee.text === 'RegExp')) wrap(node, `$regexp('${file}:${text.slice(0, node.start).split('\n').length}', `, ')');
    node.kids.forEach(visit);
  })(parse(text));
  let out = '', at = 0;
  for (const [to, , , what] of inserts.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])) { out += text.slice(at, to) + what; at = to; }
  return out + text.slice(at);
}
/** Gives each decision the number of its first counter. */
export const numbered = (all, first) => all.map((d) => { const slot = first; first += slots(d); return { ...d, slot }; });

/** The cases of a regular expression: [name, one that is like it but allows only this case] for each alternative, each member of a small class, and with and without what is optional. */
export function cases(source) {
  const found = [], put = (from, to, by, name) => found.push([name, source.slice(0, from) + by + source.slice(to)]);
  let at = 0;
  const alternatives = () => {
    const from = at, starts = [at];
    while (at < source.length && source[at] !== ')') if (source[at] === '|') starts.push(++at); else piece();
    if (starts.length > 1) for (const [i, start] of starts.entries()) { const one = source.slice(start, (starts[i + 1] ?? at + 1) - 1); put(from, at, one, `only ${one}`); }
  };
  const piece = () => {
    const from = at;
    if (source[at] === '(') { at += /^\((\?(<?[=!]|:|<\w+>))?/.exec(source.slice(at))[0].length; alternatives(); at++; }
    else if (source[at] === '[') { while (source[at] !== ']') at += source[at] === '\\' ? 2 : 1; at++; const set = source.slice(from + 1, at - 1); if (/^[^\\^-]?[^\\^]{0,3}$/.test(set) && !/.-./.test(set)) for (const c of set) put(from, at, /\w/.test(c) ? c : `\\${c}`, `${c} for ${source.slice(from, at)}`); }
    else at += source[at] === '\\' ? /^\\(p\{\w+\}|.)/i.exec(source.slice(at))[0].length : 1;
    const what = source.slice(from, at), after = source[at];
    if (after === '?' || after === '*') { if (source[++at] === '?') at++; put(from, at, '', `without ${what}`); put(from, at, after === '?' ? what : `${what}+`, `with ${what}`); }
    else if (after === '+') at++;
  };
  alternatives();
  return found;
}

/**
 * How often one part of a condition decides, alone, for yes and for no: how often the answer would be another
 * one if only that part said otherwise. `tally` has what all the parts said, where one that was not asked is undefined, and how often.
 * @param {(says: any[]) => boolean | undefined} answer @param {[any[], number][]} tally
 */
export function alone(answer, tally, part) {
  const count = { yes: 0, no: 0 };
  for (const [says, times] of tally) if (says[part] !== undefined && answer(says.with(part, !says[part])) !== answer(says)) count[says[part] ? 'yes' : 'no'] += times;
  return count;
}
