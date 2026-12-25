/* libdeflate or zlib as a plain WebAssembly module for race.js. Their code is not
   changed; this only gives it an allocator and three exports. How to build it: README.md. */
#include <stddef.h>
extern unsigned char __heap_base;
static size_t top = 0;
__attribute__((export_name("alloc"))) void *alloc(size_t n) { /* nothing is ever freed */
  if (!top) top = (size_t)&__heap_base;
  size_t at = (top + 63) & ~(size_t)63, have = __builtin_wasm_memory_size(0), need = (at + n + 65535) >> 16;
  if (need > have && __builtin_wasm_memory_grow(0, need - have) == (size_t)-1) __builtin_trap();
  top = at + n;
  return (void *)at;
}
#ifdef LIBDEFLATE
#include "libdeflate.h"
static void keep(void *p) { (void)p; }
static struct libdeflate_decompressor *d;
__attribute__((export_name("init"))) void init(void) { libdeflate_set_memory_allocator(alloc, keep); d = libdeflate_alloc_decompressor(); }
/* returns how many bytes of output there are, or -1 */
__attribute__((export_name("zlib"))) long run(const void *in, size_t n, void *out, size_t room) {
  size_t used, made;
  return libdeflate_zlib_decompress_ex(d, in, n, out, room, &used, &made) ? -1 : (long)made;
}
#else
#include "zlib.h"
static voidpf get(voidpf o, uInt a, uInt b) { (void)o; return alloc((size_t)a * b); }
static void keep(voidpf o, voidpf p) { (void)o; (void)p; }
static z_stream s;
__attribute__((export_name("init"))) void init(void) { s.zalloc = get; s.zfree = keep; inflateInit(&s); }
__attribute__((export_name("zlib"))) long run(const void *in, size_t n, void *out, size_t room) {
  inflateReset(&s);
  s.next_in = (Bytef *)in; s.avail_in = n; s.next_out = out; s.avail_out = room;
  return inflate(&s, Z_FINISH) == Z_STREAM_END ? (long)s.total_out : -1;
}
#endif
