'use strict';

/**
 * Pruebas negativas de la guardia de payloads ofuscados
 * (ciudadan_backend_26/scripts/ci/check-payload-ofuscado.js).
 *
 * Las muestras son INERTES: se generan en un temporal del sistema FUERA del
 * repo, nunca se commitean y no contienen codigo de ataque; solo reproducen los
 * patrones que la guardia debe bloquear:
 *   (a) un api.js en la raiz del arbol,
 *   (b) una linea de mas de 5 KB,
 *   (c) el marcador de version del packer,
 *   (d) el bucle de rotacion del packer,
 *   (e) un payload en un lanzador ejecutable sin extension,
 *   (f) un archivo rastreado que no se puede leer (fail-closed),
 *   (g) un payload staged con el worktree limpio,
 *   (h) un init fuera de la allowlist exacta,
 *   (i) un modo Git no regular (symlink/gitlink).
 *
 * Ejecutar: node --test ciudadan_backend_26/tests/check-payload-ofuscado.test.js
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GUARDIA = path.join(__dirname, '..', 'scripts', 'ci', 'check-payload-ofuscado.js');

// Los marcadores se arman por concatenacion para que este archivo de pruebas
// NO sea detectado por la propia guardia (que escanea los .js del repo).
const MARCADOR_VERSION = 'global' + "['!']";
const MARCADOR_BUCLE = 'while(!!' + '[]){try{';

const temporal = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ci-guardia-payload-'));

const ejecutarGuardia = (dir) =>
  spawnSync(process.execPath, [GUARDIA, dir], { encoding: 'utf8' });

const ejecutarGuardiaEnRepo = (root) =>
  spawnSync(process.execPath, [GUARDIA], {
    encoding: 'utf8',
    env: { ...process.env, GUARDIA_ROOT: root },
  });

const escribir = (dir, nombre, contenido) => {
  fs.writeFileSync(path.join(dir, nombre), contenido, 'utf8');
};

test('detecta un api.js en la raiz del arbol', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  escribir(dir, 'api.js', '// MUESTRA INERTE: no es codigo malicioso.\nmodule.exports = {};\n');

  const res = ejecutarGuardia(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, /api\.js/);
  assert.match(res.stderr, /archivo prohibido/);
});

test('detecta una linea de mas de 5 KB', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const larga = 'A'.repeat(6000);
  escribir(dir, 'linea-larga.js', `// MUESTRA INERTE\nconst relleno = "${larga}";\nmodule.exports = relleno;\n`);

  const res = ejecutarGuardia(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, /linea-larga\.js/);
  assert.match(res.stderr, /linea \d+ de 6\d{3} bytes/);
});

test('detecta el marcador de version del packer', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  escribir(dir, 'marcador-version.js', `// MUESTRA INERTE\n${MARCADOR_VERSION} = '8-prueba';\n`);

  const res = ejecutarGuardia(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, /marcador-version\.js/);
  assert.match(res.stderr, /marcador de packer/);
});

test('detecta una linea de mas de 5 KB en un lanzador sin extension', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const larga = 'A'.repeat(6000);
  escribir(dir, 'init', `// MUESTRA INERTE\nconst relleno = "${larga}";\n`);

  const res = ejecutarGuardia(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - init:/);
  assert.match(res.stderr, /linea \d+ de 6\d{3} bytes/);
});

test('detecta el bucle de rotacion del packer', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  escribir(dir, 'bucle-packer.js', `// MUESTRA INERTE\n${MARCADOR_BUCLE}catch (e) {}\n`);

  const res = ejecutarGuardia(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, /bucle-packer\.js/);
  assert.match(res.stderr, /bucle de rotacion/);
});

test('un arbol limpio pasa la guardia (control positivo)', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  escribir(dir, 'limpio.js', '// Archivo normal de ejemplo.\nmodule.exports = { ok: true };\n');

  const res = ejecutarGuardia(dir);
  assert.equal(res.status, 0, `la guardia debe pasar; stderr: ${res.stderr}`);
  assert.match(res.stdout, /Guardia OK/);
});

test('la guardia actual del repo pasa (arbol limpio)', () => {
  const res = spawnSync(process.execPath, [GUARDIA], { encoding: 'utf8' });
  assert.equal(res.status, 0, `la guardia debe pasar sobre el repo; stderr: ${res.stderr}`);
  assert.match(res.stdout, /Guardia OK/);
});

test('detecta un api.js RASTREADO en un repo git temporal (modo repo, igual que CI)', (t) => {
  // Reproduce el escenario real de CI: el payload llega como archivo versionado
  // en el checkout del PR (no como archivo suelto en disco), de modo que la
  // guardia debe detectarlo tambien en modo repo (git ls-files).
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  escribir(dir, 'api.js', '// MUESTRA INERTE: no es codigo malicioso.\nmodule.exports = {};\n');
  const add = spawnSync('git', ['-C', dir, 'add', 'api.js'], { encoding: 'utf8' });
  assert.equal(add.status, 0, `git add fallo: ${add.stderr}`);

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, /api\.js/);
  assert.match(res.stderr, /archivo prohibido/);
});

test('detecta un init RASTREADO sin extension (modo repo, igual que CI)', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  const larga = 'A'.repeat(6000);
  escribir(dir, 'init', `// MUESTRA INERTE\nconst relleno = "${larga}";\n`);
  const add = spawnSync('git', ['-C', dir, 'add', 'init'], { encoding: 'utf8' });
  assert.equal(add.status, 0, `git add fallo: ${add.stderr}`);

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - init:/);
  assert.match(res.stderr, /linea \d+ de 6\d{3} bytes/);
});

test('falla cerrado si un archivo rastreado no se puede leer', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  const archivo = path.join(dir, 'init');
  fs.writeFileSync(archivo, '// temporal\n', 'utf8');
  const add = spawnSync('git', ['-C', dir, 'add', 'init'], { encoding: 'utf8' });
  assert.equal(add.status, 0, `git add fallo: ${add.stderr}`);
  fs.rmSync(archivo, { force: true });

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - init:/);
  assert.match(res.stderr, /archivo rastreado no legible \(ENOENT\) en worktree/);
});

test('detecta payload staged aunque el worktree este limpio', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  const larga = 'A'.repeat(6000);
  const archivo = path.join(dir, 'init');
  fs.writeFileSync(archivo, `// MUESTRA INERTE STAGED\nconst relleno = "${larga}";\n`, 'utf8');
  const add = spawnSync('git', ['-C', dir, 'add', 'init'], { encoding: 'utf8' });
  assert.equal(add.status, 0, `git add fallo: ${add.stderr}`);
  fs.writeFileSync(archivo, '// worktree limpio\n', 'utf8');

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - init:/);
  assert.match(res.stderr, /indice Git/);
  assert.match(res.stderr, /linea \d+ de 6\d{3} bytes/);
});

test('rechaza un init fuera de la allowlist exacta', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  const rel = 'ciudadan_frontend/init';
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), '// MUESTRA INERTE\n', 'utf8');
  const add = spawnSync('git', ['-C', dir, 'add', rel], { encoding: 'utf8' });
  assert.equal(add.status, 0, `git add fallo: ${add.stderr}`);

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - ciudadan_frontend\/init:/);
  assert.match(res.stderr, /fuera de la allowlist exacta de rutas/);
});

test('rechaza un init en una ruta fuera de la allowlist', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'init'), '// inocuo pero no allowlisted\n', 'utf8');
  const add = spawnSync('git', ['-C', dir, 'add', 'scripts/init'], { encoding: 'utf8' });
  assert.equal(add.status, 0, `git add fallo: ${add.stderr}`);

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - scripts\/init:/);
  assert.match(res.stderr, /init fuera de la allowlist exacta de rutas/);
});

test('rechaza un modo Git no regular sin inspeccionar su contenido', (t) => {
  const dir = temporal();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q', dir], { encoding: 'utf8' });
  const blob = spawnSync('git', ['-C', dir, 'hash-object', '-w', '--stdin'], {
    encoding: 'utf8',
    input: 'destino\n',
  });
  assert.equal(blob.status, 0, `hash-object fallo: ${blob.stderr}`);
  const update = spawnSync('git', ['-C', dir, 'update-index', '--add', '--cacheinfo', `120000,${blob.stdout.trim()},link.js`], { encoding: 'utf8' });
  assert.equal(update.status, 0, `update-index fallo: ${update.stderr}`);

  const res = ejecutarGuardiaEnRepo(dir);
  assert.equal(res.status, 1, `la guardia debe fallar; stderr: ${res.stderr}`);
  assert.match(res.stderr, / - link\.js:/);
  assert.match(res.stderr, /modo Git no regular/);
});

test('un directorio inexistente es error de uso (exit 2)', () => {
  const res = spawnSync(process.execPath, [GUARDIA, '/tmp/no-existe-ci-guardia-xyz'], { encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /no existe o no es un directorio/);
});
