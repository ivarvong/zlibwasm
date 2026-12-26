// node bench/race/corpus.js DIR
// Downloads the files of the race into DIR and checks them by SHA-256: the
// Silesia corpus, which decompressors are usually measured on, the three JSON
// files of nativejson-benchmark, and 15 files that zlibwasm was not tuned on.
// 227 MB; what is there and right is kept.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const silesia = 'https://raw.githubusercontent.com/MiloszKrajewski/SilesiaCorpus/3f3fa2cdbbb3795c903b74e774acb309e1360337/';
const json = 'https://raw.githubusercontent.com/miloyip/nativejson-benchmark/478d5727c2a4048e835a29c65adecc7d795360d5/data/';
const held = { '.json': 'https://raw.githubusercontent.com/simdjson/simdjson-data/4197c425e857f0ec38e89822fdd0bd9ea21f4daf/jsonexamples/', other: 'https://raw.githubusercontent.com/google/snappy/946606459314e55d029c85f9a8c46f8809467f0f/testdata/' };
/** @type {Record<string, string>} */
export const files = {
  'dickens': 'b24c37886142e11d0ee687db6ab06f936207aa7f2ea1fd1d9a36763c7a507e6a',
  'mozilla': '657fc3764b0c75ac9de9623125705831ebbfbe08fed248df73bc2dc66e2a963b',
  'mr': '68637ed52e3e4860174ed2dc0840ac77d5f1a60abbcb13770d5754e3774d53e6',
  'nci': 'fc63a31770947b8c2062d3b19ca94c00485a232bb91b502021948fee983e1635',
  'ooffice': 'e7ee013880d34dd5208283d0d3d91b07f442e067454276095ded14f322a656eb',
  'osdb': '60f027179302ca3ad87c58ac90b6be72ec23588aaa7a3b7fe8ecc0f11def3fa3',
  'reymont': '0eac0114a3dfe6e2ee1f345a0f79d653cb26c3bc9f0ed79238af4933422b7578',
  'samba': '93ba07bc44d8267789c1d911992f40b089ffa2140b4a160fac11ccae9a40e7b2',
  'sao': 'c2d0ea2cc59d4c21b7fe43a71499342a00cbe530a1d5548770e91ecd6214adcc',
  'webster': '6a68f69b26daf09f9dd84f7470368553194a0b294fcfa80f1604efb11143a383',
  'x-ray': '7de9fce1405dc44ae5e6813ed21cd5751e761bd4265655a005d39b9685d1c9ad',
  'xml': '0e82e54e695c1938e4193448022543845b33020c8be6bf3bf3ead2224903e08c',
  'canada.json': 'f83b3b354030d5dd58740c68ac4fecef64cb730a0d12a90362a7f23077f50d78',
  'citm_catalog.json': 'a73e7a883f6ea8de113dff59702975e60119b4b58d451d518a929f31c92e2059',
  'twitter.json': 'a08b769f32b95f426cbc3abafcec65c1a19d3eb544d4ddf320eae142c99efc5d',
};
/** Chosen before an earlier round of tuning. No version was tuned on them. @type {Record<string, string>} */
export const heldBack = {
  'apache_builds.json': 'f8e3422ac7d3c3550674afcb37e979e4e9bbeccffdb66933423495d55b6f5c74',
  'geo.protodata': '7c2875cd6d06c954240ba644618d1e1f2a167e4541731f019de5b4c1f8080f24',
  'github_events.json': 'c9eebb2cf2d46649059e9d48700919bacb3e8e0fb58452065a1a9de7778fd22e',
  'gsoc-2018.json': '72f1ef4898d88049da856c2ab8f4ec3e2c968ce209b2bbfd16cef842eb2e185f',
  'html': '5912445a6d50df1079f022d7e01fa615f5d128d53bad88acbf4f49e62a7ea759',
  'instruments.json': 'f3069235d4e2695d36c0c7735a435a7abb279fc4d64bbcf4ed9f888b8da1fdb9',
  'kppkn.gtb': '1df7e44e4ec9bad952e7716fbdba0a2208665091866ded43407d03ed9ce23c24',
  'lcet10.txt': '5314ba1dbb03f471df88bec6cd120a938ef60d0fd3511c5c1dce61bf7463245f',
  'marine_ik.json': '61590a397542ae274ccd8a47ba9f64e7c9216a223a5e7e702dea5b2375411d62',
  'mesh.json': '45bc8bf429340a874a7af8ea7056d60497402f80f55dba1e6ecc4ca8f1e46aff',
  'numbers.json': '82e9ddfe00963110ed8a0704e7df4d1ad1af9c0f336d1b24431ebc63cf430a2b',
  'plrabn12.txt': '07e2e0b461af78c7c647cb53dab39de560198e16f799b4516eccf0fbd69f764c',
  'random.json': '61a3544f2bc987b7378c66a9025b1f23eb5456d4f0443595c06d6fc20f3b0a68',
  'update-center.json': 'e7b6a037bfdb5abdf122fa3445ddfacea78522a23df31c4799884c4ebf4c01fa',
  'urls.10K': '0319ce7fe1f51b14eace3de879fe7da15418d1525d3176c2b26c5985943a3cad',
};

/** The one file in a .zip. @param {Buffer} zip */
function unzip(zip) {
  const directory = zip.readUInt32LE(zip.lastIndexOf('PK\x05\x06', undefined, 'latin1') + 16), at = zip.readUInt32LE(directory + 42);
  const from = at + 30 + zip.readUInt16LE(at + 26) + zip.readUInt16LE(at + 28);
  return zlib.inflateRawSync(zip.subarray(from, from + zip.readUInt32LE(directory + 20)));
}

if (import.meta.main ?? process.argv[1]?.endsWith('corpus.js')) {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: node bench/race/corpus.js DIR'); process.exit(1); }
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, sha256] of Object.entries({ ...files, ...heldBack })) {
    const file = path.join(dir, name), right = (/** @type {Buffer} */ data) => crypto.createHash('sha256').update(data).digest('hex') === sha256;
    if (fs.existsSync(file) && right(fs.readFileSync(file))) continue;
    const own = name.endsWith('.json'), zipped = !own && name in files, from = name in files ? (own ? json : silesia) : held[own ? '.json' : 'other'];
    const response = await fetch(from + name + (zipped ? '.zip' : ''));
    if (!response.ok) throw new Error(`${response.url}: ${response.status}`);
    const got = Buffer.from(await response.arrayBuffer()), data = zipped ? unzip(got) : got;
    if (!right(data)) throw new Error(`${name} is not the file it was: its SHA-256 differs`);
    fs.writeFileSync(file, data);
    console.log(`${name}: ${data.length} bytes`);
  }
}
