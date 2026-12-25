// The assembler. Expected bytes are worked out by hand from the WebAssembly
// specification, 5 (binary format) and 6 (text format).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WatError, assemble, constants, expand, parse, sleb, uleb } from '../tools/wat.js';

const HEADER = '0061736d01000000';
const hex = (text, options) => Buffer.from(assemble(parse(text), options)).toString('hex').replace(HEADER, '');
/** The bytes of one function's body, without its size and local declarations. */
const body = (code, declarations = '') => { const all = hex(`(module (memory 1) (func ${declarations} ${code}))`); return all.slice(all.indexOf('0a') + 10); };
const instance = (text) => new WebAssembly.Instance(new WebAssembly.Module(assemble(parse(text)))).exports;

test('LEB128, the specification\'s own examples and the edges', () => {
  const hexOf = (bytes) => Buffer.from(bytes).toString('hex');
  assert.equal(hexOf(uleb(624485)), 'e58e26');
  assert.equal(hexOf(sleb(-123456n)), 'c0bb78');
  for (const [n, bytes] of [[0, '00'], [127, 'ff00'], [63, '3f'], [64, 'c000'], [-64, '40'], [-65, 'bf7f'], [-1, '7f']]) assert.equal(hexOf(sleb(BigInt(n))), bytes);
  assert.equal(hexOf(uleb(2 ** 32 - 1)), 'ffffffff0f');
  for (const n of [-1, 1.5, NaN, Infinity, 2 ** 53, '5']) assert.throws(() => uleb(n), /is not an unsigned integer/);
  assert.equal(hexOf(sleb(-(2n ** 63n))), '8080808080808080807f');
});

test('a whole module, section by section', () => {
  assert.equal(hex(`(module
    (memory (export "m") 1 2)
    (global $g (mut i32) (i32.const 7))
    (func $add (export "add") (param $a i32) (param $b i32) (result i32) (local i64 i64) (local $c i32)
      (i32.add (local.get $a) (local.get $b)))
    (func $start (global.set $g (call $add (i32.const 1) (i32.const 2))))
    (data (i32.const 8) "a\\00\\ff\\n")
    (start $start))`), [
    '010a02' + '60027f7f017f' + '600000', // types: (i32 i32) -> i32, () -> ()
    '03030200' + '01',                    // functions: types 0 and 1
    '050401010102',                       // memory: 1 to 2 pages
    '0606017f0141070b',                   // global: mutable i32, i32.const 7
    '070b02' + '016d0200' + '036164640000', // exports: "m" memory 0, "add" function 0
    '080101',                             // start: function 1
    '0a1802' + '0b02027e017f200020016a0b' + '0a00410141021000' + '24000b', // code
    '0b0a010041080b046100ff0a',           // data
  ].join(''));
});

test('functions of the same type share it, and no others do', () => {
  assert.equal(hex('(module (func (param i32)) (func (param i32) (local i64)) (func (result i32) (i32.const 0)) (func (param i32) (result i32) (local.get 0)))').slice(0, 46), '010e03' + '60017f00' + '6000017f' + '60017f017f' + '0305' + '0400000102');
});

test('nothing at all, and a module with nothing in it', () => {
  assert.equal(hex('(module)'), '');
  assert.equal(hex('(module (func (param) (result) (local)))'), hex('(module (func))'));
  assert.equal(expand(''), '');
  assert.deepEqual([...parse('')], []);
});

test('memory of any size the engine takes, and every type', () => {
  assert.equal(hex('(module (import "a" "b" (func (param i32 i64 f32 f64 v128))))'), '0109' + '01' + '60057f7e7d7c7b00' + '0207' + '01' + '01610162' + '0000');
  assert.equal(hex('(module (memory 0 0))'), '0504' + '01' + '010000');
  assert.equal(hex('(module (memory 65536))'), '0505' + '01' + '00808004');
});

test('instructions and their immediates', () => {
  const cases = {
    '(drop (i32.const -1))': '417f1a',
    '(drop (i32.const 0xffffffff))': '417f1a',
    '(drop (i32.const -2147483648))': '418080808078' + '1a',
    '(drop (i64.const 0xffff_ffff_ffff_ffff))': '427f1a',
    '(drop (i64.const 0x7fff_ffff_ffff_ffff))': '42ffffffffffffffffff001a',
    '(drop (f64.const 1.5))': '44000000000000f83f1a',
    '(drop (i32.load (i32.const 0)))': '41002802001a',
    '(drop (i32.load offset=300 align=1 (i32.const 0)))': '4100' + '2800ac02' + '1a',
    '(drop (i32.load offset=4294967295 (i32.const 0)))': '4100' + '2802ffffffff0f' + '1a',
    '(drop (v128.const i64x2 0xffffffffffffffff 1))': 'fd0c' + 'ffffffffffffffff' + '0100000000000000' + '1a',
    '(i64.store align=2 (i32.const 0) (i64.const 0))': '41004200370100',
    '(memory.copy (i32.const 1) (i32.const 2) (i32.const 3))': '410141024103fc0a0000',
    '(memory.fill (i32.const 1) (i32.const 2) (i32.const 3))': '410141024103fc0b00',
    '(drop (i64.trunc_sat_f64_u (f64.const 0)))': '440000000000000000' + 'fc07' + '1a',
    '(drop (v128.const i16x8 1 2 3 4 5 6 7 -1))': 'fd0c' + '0100020003000400050006000700ffff' + '1a',
    '(drop (i32x4.extract_lane 3 (v128.load (i32.const 0))))': '4100' + 'fd000400' + 'fd1b03' + '1a',
    '(drop (i32x4.dot_i16x8_s (v128.const i64x2 0 0) (v128.const i64x2 0 0)))': `${`fd0c${'00'.repeat(16)}`.repeat(2)}fdba011a`,
  };
  for (const [code, bytes] of Object.entries(cases)) assert.equal(body(code), `${bytes}0b`, code);
  for (const [as, plain] of [['+1.5', '1.5'], ['3.', '3'], ['15E-1', '1.5'], ['15e-1', '1.5'], ['1e+3', '1000'], ['-2', '-2.0']]) assert.equal(body(`(drop (f64.const ${as}))`), body(`(drop (f64.const ${plain}))`), as);
});

test('every instruction has the opcode and the natural alignment the specification gives it', () => {
  // 5.4 of the specification: name, opcode, and for loads and stores log2 of the alignment
  const listed = `unreachable 00 nop 01 return 0f drop 1a select 1b memory.size 3f00 memory.grow 4000 memory.copy fc0a0000 memory.fill fc0b00
    i32.load 2802 i64.load 2903 i32.load8_s 2c00 i32.load8_u 2d00 i32.load16_s 2e01 i32.load16_u 2f01 i64.load8_u 3100 i64.load16_u 3301 i64.load32_u 3502
    i32.store 3602 i64.store 3703 i32.store8 3a00 i32.store16 3b01 v128.load fd0004 v128.store fd0b04
    i32.eqz 45 i32.eq 46 i32.ne 47 i32.lt_s 48 i32.lt_u 49 i32.gt_s 4a i32.gt_u 4b i32.le_s 4c i32.le_u 4d i32.ge_s 4e i32.ge_u 4f
    i64.eqz 50 i64.eq 51 i64.ne 52 i64.lt_s 53 i64.lt_u 54 i64.gt_s 55 i64.gt_u 56 i64.le_s 57 i64.le_u 58 i64.ge_s 59 i64.ge_u 5a
    f64.eq 61 f64.ne 62 f64.lt 63 f64.gt 64 f64.le 65 f64.ge 66
    i32.clz 67 i32.ctz 68 i32.popcnt 69 i32.add 6a i32.sub 6b i32.mul 6c i32.div_s 6d i32.div_u 6e i32.rem_s 6f i32.rem_u 70
    i32.and 71 i32.or 72 i32.xor 73 i32.shl 74 i32.shr_s 75 i32.shr_u 76 i32.rotl 77 i32.rotr 78
    i64.clz 79 i64.ctz 7a i64.popcnt 7b i64.add 7c i64.sub 7d i64.mul 7e i64.div_s 7f i64.div_u 80 i64.rem_s 81 i64.rem_u 82
    i64.and 83 i64.or 84 i64.xor 85 i64.shl 86 i64.shr_s 87 i64.shr_u 88 i64.rotl 89 i64.rotr 8a
    i32.wrap_i64 a7 i64.extend_i32_s ac i64.extend_i32_u ad f64.convert_i64_u ba i64.trunc_sat_f64_u fc07
    i8x16.swizzle fd0e i8x16.splat fd0f v128.and fd4e v128.or fd50 v128.xor fd51 i16x8.extadd_pairwise_i8x16_s fd7c i16x8.extadd_pairwise_i8x16_u fd7d
    i32x4.extadd_pairwise_i16x8_u fd7f i16x8.extend_low_i8x16_u fd8901 i16x8.extend_high_i8x16_u fd8a01 i16x8.add fd8e01 i16x8.mul fd9501 i32x4.add fdae01 i32x4.dot_i16x8_s fdba01`.split(/\s+/);
  for (let i = 0; i < listed.length; i += 2) assert.equal(body(`(${listed[i]})`), `${listed[i + 1]}${/load|\.store/.test(listed[i]) ? '00' : ''}0b`, listed[i]); // no offset
  assert.throws(() => body('(-)'), /unknown instruction -/);
});

test('an import, and exports of every kind, before and after what they name', () => {
  const module = new WebAssembly.Module(assemble(parse(`(module
    (import "host" "twice" (func $twice (param $n i32) (result i32)))
    (import "host" "seen" (func (param i32 i64)))
    (export "run" (func $run)) (export "state" (global $state)) (export "bytes" (memory $bytes))
    (memory $bytes 1 2)
    (global $other (export "other") i64 (i64.const -5))
    (global $state (mut i32) (i32.const 1))
    (func $run (export "once") (export "more") (param $n i32) (result i32) (call 1 (local.get 0) (global.get $other)) (call $twice (i32.add (local.get $n) (global.get $state))))
    (func $begin (global.set 1 (i32.const 20)))
    (start 3))`), { names: true }));
  assert.deepEqual(WebAssembly.Module.imports(module), [{ module: 'host', name: 'twice', kind: 'function' }, { module: 'host', name: 'seen', kind: 'function' }]);
  const seen = [], { exports } = new WebAssembly.Instance(module, { host: { twice: (n) => 2 * n, seen: (...args) => { seen.push(args); } } });
  assert.deepEqual(Object.keys(exports), ['run', 'state', 'bytes', 'other', 'once', 'more']);
  assert.equal(exports.run(1), 42);
  assert.deepEqual([seen, exports.state.value, exports.other.value, exports.bytes.buffer.byteLength], [[[1, -5n]], 20, -5n, 65536]);
  // in the names, functions count from the imports on: 0 is twice, 2 is run and its local 0 is n
  const [names] = WebAssembly.Module.customSections(module, 'name');
  assert.equal(new Uint8Array(names)[0], 1); // and the module itself has none
  assert(Buffer.from(names).toString('hex').includes('03' + '00' + '05' + Buffer.from('twice').toString('hex') + '02' + '03' + Buffer.from('run').toString('hex')));
  assert(Buffer.from(names).toString('hex').includes('02' + '08' + '02' + '02' + '01' + '0001' + '6e' + '0300'));
});

test('blocks, labels by name and by depth, shadowed labels', () => {
  assert.equal(body('(block $a (loop $b (br_if $a (i32.const 1)) (br $b)))'), '02400340' + '41010d01' + '0c00' + '0b0b0b');
  assert.equal(body('(if (i32.const 1) (then (nop)))'), '4101' + '0440' + '01' + '0b0b');
  assert.equal(body('(block $a (block $a (br $a)) (br 0))'), '02400240' + '0c00' + '0b' + '0c00' + '0b0b');
  assert.equal(body('(block $a (block $b (br_table $a $b 2 (i32.const 0))))'), '02400240' + '41000e02010002' + '0b0b0b');
  assert.equal(body('(block $a (if $b (br_if $a (i32.const 1)) (then (br $b)) (else (br $a))))'), '0240' + '41010d00' + '0440' + '0c00' + '050c01' + '0b0b0b'); // the condition is outside
  assert.equal(body('(drop (if $x (result i32) (i32.const 1) (then (br $x (i32.const 2))) (else (i32.const 3))))'), '4101047f' + '41020c00' + '0541030b' + '1a0b');
});

test('every instruction the table knows passes the engine\'s validation', () => {
  const { all } = instance(`(module (memory 1) (func (export "all") (result i32) (local $i i32) (local $j i64) (local $f f64) (local $v v128)
    ${['eqz', 'clz', 'ctz', 'popcnt'].map((op) => `(drop (i32.${op} (local.get $i))) (drop (i64.${op} (local.get $j)))`).join('\n')}
    ${'eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u add sub mul and or xor shl shr_s shr_u rotl rotr'.split(' ').map((op) => `(drop (i32.${op} (local.get $i) (local.get $i))) (drop (i64.${op} (local.get $j) (local.get $j)))`).join('\n')}
    ${'div_s div_u rem_s rem_u'.split(' ').map((op) => `(drop (i32.${op} (local.get $i) (i32.const 1))) (drop (i64.${op} (local.get $j) (i64.const 1)))`).join('\n')}
    ${'eq ne lt gt le ge'.split(' ').map((op) => `(drop (f64.${op} (local.get $f) (local.get $f)))`).join('\n')}
    ${'i32.load i32.load8_s i32.load8_u i32.load16_s i32.load16_u i64.load i64.load8_u i64.load16_u i64.load32_u v128.load'.split(' ').map((op) => `(drop (${op} (local.get $i)))`).join('\n')}
    ${'i32.store i32.store8 i32.store16'.split(' ').map((op) => `(${op} (local.get $i) (local.get $i))`).join('\n')} (i64.store (local.get $i) (local.get $j)) (v128.store (local.get $i) (local.get $v))
    ${'i16x8.extend_low_i8x16_u i16x8.extend_high_i8x16_u i16x8.extadd_pairwise_i8x16_s i16x8.extadd_pairwise_i8x16_u i32x4.extadd_pairwise_i16x8_u'.split(' ').map((op) => `(drop (${op} (local.get $v)))`).join('\n')}
    ${'i8x16.swizzle v128.and v128.or v128.xor i16x8.add i16x8.mul i32x4.add i32x4.dot_i16x8_s'.split(' ').map((op) => `(drop (${op} (local.get $v) (local.get $v)))`).join('\n')}
    (drop (i8x16.splat (local.get $i)))
    (drop (f64.convert_i64_u (i64.extend_i32_s (i32.wrap_i64 (i64.extend_i32_u (local.get $i))))))
    (drop (memory.grow (i32.const 0))) (nop)
    (block (br_if 0 (i32.const 1)) (unreachable))
    (return (select (memory.size) (i32.const 5) (i32.const 1)))))`);
  assert.equal(all(), 1);
});

test('names, for profilers', () => {
  assert.equal(hex('(module $m (func $f (param $a i32) (local $b i32)))', { names: true }), [
    '01050160017f00' + '03020100' + '0a06010401017f0b',
    '001d' + '046e616d65',                       // custom section "name"
    '0002' + '016d',                             // the module is m
    '0104' + '01' + '000166',                    // function 0 is f
    '0209' + '01' + '0002' + '000161' + '010162', // its locals 0 and 1 are a and b
    '0701' + '00',                               // no globals
  ].join(''));
});

test('what it does not know is an error with a line number', () => {
  const cases = {
    '(module\n (func (nonsense)))': /^line 2: unknown instruction nonsense/,
    '(module (func\n\n (br $x)))': /^line 3: unknown label \$x/,
    '(module (func (local.get $x)))': /unknown local \$x/,
    '(module (func (call 1)))': /unknown function 1/,
    '(module (func (global.get $g)))': /unknown global \$g/,
    '(module (func $a) (func $a))': /duplicate function \$a/,
    '(module (func (param $a i32) (local $a i32)))': /duplicate local \$a/,
    '(module (func (i32.const 4294967296)))': /does not fit in i32/,
    '(module (func (i32.const -2147483649)))': /-2147483649 does not fit in i32/,
    '(module (func (i64.const 0x1_0000_0000_0000_0000)))': /does not fit in i64/,
    '(module (func (i32.const)))': /i32.const needs an immediate/,
    '(module (func (i32.const (nop))))': /i32.const needs an immediate/,
    '(module (func (i32.const ten)))': /expected an integer, got ten/,
    '(module (func (i32.load align=8 (i32.const 0))))': /bad alignment 8/,
    '(module (func (i32.load align=3 (i32.const 0))))': /bad alignment 3/,
    '(module (func i32.const 1 drop))': /expected a folded instruction, got i32.const/,
    '(module (func (if (i32.const 1) (nop))))': /expected \(if condition/,
    '(module (func (if (i32.const 1) (then) (nop))))': /expected \(if condition/,
    '(module (func (if (i32.const 1) (then) (else) (nop))))': /expected \(if condition/,
    '(module (table 1 funcref))': /unsupported field table/,
    '(module (func (if $a (br_if $a (i32.const 1)) (then))))': /unknown label \$a/,
    '(module (func (param i31)))': /unknown type i31/,
    '(module (func)': /unclosed \(/,
    '\n(module\n (func)': /^line 2: unclosed \(/,
    '(module))': /unmatched \)/,
    '(module (func\n (block\n nop)))': /^line 2: expected a folded instruction, got nop/,
    '(module (data (i32.const 0) "\\q"))': /bad escape/,
    '(module (; a comment ;))': /unexpected ";"/,
    '\n(module) (module)': /^line 1: expected one \(module/,
    '(module func)': /expected a field, got func/,
    '(module (func "$f"))': /expected a folded instruction, got a string/,
    '(module (global))': /unknown type undefined/,
    '(module (func (if)))': /expected a folded instruction, got undefined/,
    '(module (func (if $a)))': /expected a folded instruction, got undefined/,
    '(module (func (if (i32.const 1))))': /expected \(if condition/,
    '(func)': /expected one \(module/,
    '(module (func (call f)))': /unknown function f/,
    '(module (memory "1"))': /expected an integer, got a string/,
    '(module (memory +1))': /expected a number up to 65536, got \+1/,
    '(module (func (br "0")))': /unknown label a string/,
    '(module (func (f64.const "1")))': /expected a decimal number, got a string/,
    '(module (import "a" "b"))': /only function imports/,
    '(module (global i32 (i32.const 0)) (import "a" "b" (func)))': /imports must come first/,
    '(module (func) (export "f" func))': /expected \(export/,
    '(module (memory 1) (memory 1))': /only one memory/,
    '(module (memory -1))': /expected a number up to 65536, got -1/,
    '(module (memory 65537))': /expected a number up to 65536/,
    '(module (memory 2 1))': /expected \(memory least most\)/,
    '(module (memory 1 0))': /expected \(memory least most\)/,
    '(module (memory))': /expected \(memory least most\)/,
    '(module (memory 1 2 3))': /unexpected 3/,
    '(module (func) (start 0) (start 0))': /only one start/,
    '(module (func) (start 0 1))': /unexpected 1/,
    '(module (func $f) (start $f $f))': /unexpected \$f/,
    '(module (func) (export "f" (table 0)))': /expected \(export/,
    '(module (func (export "a" "b")))': /unexpected a string/,
    '(module (func) (export "f"))': /expected \(export/,
    '(module (func) (export "f" (constructor 0)))': /expected \(export/,
    '(module (func) (export "f" (func 0) 5))': /unexpected 5/,
    '(module (func) (export f (func 0)))': /expected a string, got f/,
    '(module (func (export f)))': /expected a string, got f/,
    '(module (func) (export "f" (func "0")))': /unknown function a string/,
    '(module (export "m" (memory 0)))': /unknown memory 0/,
    '(module (memory 1) (export "m" (memory 1)))': /unknown memory 1/,
    '(module (memory 1) (export "m" (memory 0 0)))': /unexpected 0/,
    '(module (memory 1) (data (local.get 0) "a"))': /unknown local 0/,
    '(module (memory 1) (data (i32.const 0) abc))': /expected a string, got abc/,
    '(module (global (const i32) (i32.const 1)))': /unknown type \(const/,
    '(module (global i32 (i32.const 1) (i32.const 2)))': /unexpected \(i32.const/,
    '(module (global (mut i32 i32) (i32.const 1)))': /unexpected i32/,
    '(module (global i32 (local.get 0)))': /unknown local 0/,
    '(module (import "a" "b" (func (param i32) (nop))))': /unexpected \(nop/,
    '(module (import "a" "b" (func) 5))': /unexpected 5/,
    '(module (import "a" "b" (func)) 5)': /expected a field, got 5/,
    '(module (import "a" "b" (memory 1)))': /only function imports/,
    '(module (func (param $a i32 i32)))': /expected one type for \$a/,
    '(module (func (local $a)))': /expected one type for \$a/,
    '(module (func (result $a i32)))': /unknown type \$a/,
    '(module (func (param "i32")))': /unknown type a string/,
    '(module (func ("nop")))': /unknown instruction a string/,
    '(module (func (block (result i32 i32) (nop))))': /at most one result/,
    '(module (func (br_table (i32.const 0))))': /br_table needs a label/,
    '(module (func (br 1)))': /unknown label 1/,
    '(module (func (i32.load align=0 (i32.const 0))))': /bad alignment 0/,
    '(module (func (i32.load align=4 offset=4 (i32.const 0))))': /expected a folded instruction, got offset=4/,
    '(module (func (i32.load offset=4 offset=4 (i32.const 0))))': /expected a folded instruction, got offset=4/,
    '(module (func (i32.load offset=-4 (i32.const 0))))': /expected a number/,
    '(module (func (i32.load offset= (i32.const 0))))': /expected an integer/,
    '(module (func (i32x4.extract_lane 4 (local.get 0))))': /expected a number up to 3, got 4/,
    '(module (func (i32x4.extract_lane -1 (local.get 0))))': /expected a number up to 3, got -1/,
    '(module (func (f64.const inf)))': /expected a decimal number, got inf/,
    '(module (func (f64.const 0x1p3)))': /expected a decimal number/,
    '(module (func (f64.const .5)))': /expected a decimal number/,
    '(module (func (f64.const five)))': /expected a decimal number/,
    '(module (func (i32.const _1)))': /expected an integer, got _1/,
    '(module (func (i32.const 1__2)))': /expected an integer/,
    '(module (func (i32.const 0x)))': /expected an integer/,
    '(module (func (i32.const 0x_1)))': /expected an integer/,
    '(module (func) (import "a" "b" (func)))': /imports must come first/,
    '(module (memory 1) (import "a" "b" (func)))': /imports must come first/,
    '(module (import $x "a" "b" (func)))': /unexpected \$x/,
    '(module (func) (export $x "b" (func 0)))': /unexpected \$x/,
    '(module (func (f64.const 1e999)))': /does not fit in f64/,
    '(module (func (v128.const i32x2 1 2)))': /bad v128 shape/,
    '(module (func (v128.const i8x016 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0)))': /bad v128 shape/,
    '(module (func (v128.const i8x16 256 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0)))': /256 does not fit in i8/,
    '(module (func $ (nop)))': /expected a folded instruction, got \$$/,
    '(module (func $a[0]))': /unexpected "\["/,
    '(module\u00a0(func))': /unexpected "\u00a0"/,
    '(module (memory 1) (data (i32.const 0) "a""b"))': /expected a blank before "b"/,
    '(module (memory 1) (data (i32.const 0)"a"5))': /expected a blank before 5/,
    '(module (data (i32.const 0) "a\nb"))': /unexpected "\\""/,
  };
  for (const [text, message] of Object.entries(cases)) assert.throws(() => assemble(parse(text)), (e) => e instanceof WatError && message.test(e.message) && e.message.startsWith(`line ${e.line}: `), text);
});

test('strings are UTF-8, and escapes are bytes', () => {
  assert.equal(hex('(module (memory (export "") 1) (data (i32.const 0) "" "a"))'), hex('(module (memory 1) (data (i32.const 0) "a"))').replace('0b07', '0704' + '01' + '000200' + '0b07'));
  assert.equal(hex(String.raw`(module (memory 1) (data (i32.const 0) "\t\n\r\"\'\\\00\fF"))`), hex('(module (memory 1) (data (i32.const 0) "\\09\\0a\\0d\\22\\27\\5c\\00\\ff"))'));
  assert.equal(hex('(module (memory 1) (data (i32.const 0) "\u{1f600}\\e9\\t\\\\"))'), hex('(module (memory 1) (data (i32.const 0) "\\f0\\9f\\98\\80\\e9\\09\\5c"))'));
});

test('comments and strings hide what is in them', () => {
  assert.equal(hex('(module ;; (func)\n (memory 1) (data (i32.const 0) "(;" ";;"))'), hex('(module (memory 1) (data (i32.const 0) "\\28;" ";;"))'));
});

test('named constants', () => {
  const text = '(@const A 0x10)\n(@const B-C 1)\n(@const B A*4+2)\n(@const N -3) ;; note\n(module (memory 1) (func (drop (i32.load offset=A+B (i32.const B-A*2))) (drop (i32.const N))) (data (i32.const A) "A"))';
  for (const [wrong, message] of Object.entries({
    '(@const A B)': /^line 1: cannot evaluate B/, '\n(@const A 1)\n(@const A 2)': /^line 3: duplicate constant A/, '(@const A 08x)': /expected an integer, got 08x/, '(@const A 4294967296)': /does not fit in i32/,
    '(@const B-C 1)': /expected \(@const/, '(@const a 1)': /expected \(@const/, '(@const A 1+)': /expected \(@const/, '(@const A 1 + 2)': /expected \(@const/,
    '(@const A 1/2)': /expected \(@const/, '(@const A 2**3)': /expected \(@const/, '(@const A)': /expected \(@const/, ' (@const A 1)': /expected \(@const/,
    '(@const A 0xffffffff*0xffffffff)': /cannot evaluate/,
  })) assert.throws(() => constants(wrong), (e) => e instanceof WatError && message.test(e.message), wrong);
  for (const wrong of ['NOPE', 'A+', 'A+NOPE', 'A**2', 'offset=NOPE']) assert.throws(() => expand(`(@const A 1)\n(module\n (${wrong}))`), /^WatError: line 3: cannot evaluate/, wrong);
  assert.equal(constants('(@const A 0x20000001*0x10000001-0x20000001*0x10000000)').A, 0x20000001); // both products are beyond 2^53
  assert.deepEqual({ ...constants('(@const LONG_2 1) ;;') }, { LONG_2: 1 });
  // What is not understood must never be skipped: the build goes through here first.
  assert.throws(() => expand('(module) ; (func)'), /^WatError: line 1: unexpected ";"/);
  assert.throws(() => expand('(@const A 1) (func (export "f"))'), /on a line of its own/);
  assert.equal(expand('(@const A 4)\n(@const B 1) ;; note\r\n(i32.load offset=2*A align=A) 2*A -A 0x1A*B+2 0xA'), ';; A = 4\n;; B = 1 ;; note\r\n(i32.load offset=8 align=4) 8 -4 28 0xA');
  const source = text.replace('(@const B-C 1)\n', '');
  assert.deepEqual({ ...constants(source) }, { A: 16, B: 66, N: -3 });
  assert(expand(source).endsWith('(func (drop (i32.load offset=82 (i32.const 34))) (drop (i32.const -3))) (data (i32.const 16) "A"))'));
  assert(!expand(source).includes('@const'));
});
