/* Native libdeflate or zlib-ng on the streams that race.js writes with --save=DIR.
   usage: native ROUNDS FILE SIZE [FILE SIZE...]   Output goes into one warm buffer; best of the rounds. */
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#ifdef LIBDEFLATE
#include "libdeflate.h"
#define NAME "libdeflate " LIBDEFLATE_VERSION_STRING ", native"
#else
#include "zlib-ng.h"
#define NAME "zlib-ng " ZLIBNG_VERSION ", native"
#endif
static double now(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec + t.tv_nsec / 1e9; }
int main(int count, char **args) {
#ifdef LIBDEFLATE
  struct libdeflate_decompressor *d = libdeflate_alloc_decompressor();
#endif
  if (count < 4) return 1;
  printf("%-30s", NAME);
  for (int i = 2; i + 1 < count; i += 2) {
    size_t n, size = strtoull(args[i + 1], 0, 10), made;
    FILE *file = fopen(args[i], "rb");
    if (!file) return 1;
    fseek(file, 0, SEEK_END); n = ftell(file); rewind(file);
    unsigned char *in = malloc(n), *out = malloc(size);
    if (!in || !out || fread(in, 1, n, file) != n) return 1;
    fclose(file);
    double best = 1e9;
    for (int round = 0; round <= atoi(args[1]); round++) { /* the first only warms up */
      double start = now();
#ifdef LIBDEFLATE
      if (libdeflate_zlib_decompress(d, in, n, out, size, &made)) return 2;
#else
      made = size;
      if (zng_uncompress(out, &made, in, n)) return 2;
#endif
      double time = now() - start;
      if (made != size) return 2;
      if (round && time < best) best = time;
    }
    printf("%10.0f", size / 1048576.0 / best);
    fflush(stdout);
    free(in); free(out);
  }
  puts("");
  return 0;
}
