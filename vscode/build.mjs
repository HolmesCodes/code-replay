#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(rootDir, '..');
const srcDir = path.join(rootDir, 'src');
const outDir = path.join(rootDir, 'out');
const distDir = path.join(rootDir, 'dist');

const require = createRequire(import.meta.url);
let esbuild;
try {
  esbuild = require(path.join(rootDir, 'node_modules', 'esbuild'));
} catch {
  esbuild = require(path.join(repoRoot, 'node_modules', 'esbuild'));
}

async function main() {
  fs.mkdirSync(distDir, { recursive: true });

  // 1. Copy bundled offline player HTML into dist/player.html
  const playerSrc = path.join(repoRoot, 'player.html');
  const playerDst = path.join(distDir, 'player.html');
  if (fs.existsSync(playerSrc)) {
    fs.copyFileSync(playerSrc, playerDst);
  } else {
    throw new Error(`Missing bundled player HTML at ${playerSrc}`);
  }

  // 2. Compile individual src/*.ts modules into out/*.js (ESM) for Node test runner
  if (fs.existsSync(srcDir)) {
    const entries = fs
      .readdirSync(srcDir)
      .filter((name) => name.endsWith('.ts') && !name.endsWith('.d.ts'))
      .sort()
      .map((name) => path.join(srcDir, name));

    if (entries.length > 0) {
      fs.rmSync(outDir, { recursive: true, force: true });
      fs.mkdirSync(outDir, { recursive: true });

      await esbuild.build({
        entryPoints: entries,
        outdir: outDir,
        bundle: true,
        format: 'esm',
        platform: 'node',
        target: 'node18',
        sourcemap: false,
        plugins: [
          {
            name: 'externalize-and-resolve-js',
            setup(build) {
              build.onResolve({ filter: /^\.\.?\// }, (args) => {
                if (!args.importer) return null;
                const clean = args.path.replace(/\.ts$/, '');
                const resolved =
                  clean.endsWith('.js') || clean.endsWith('.mjs') || clean.endsWith('.cjs')
                    ? clean
                    : `${clean}.js`;
                return { path: resolved, external: true };
              });
              build.onResolve({ filter: /^[^./]/ }, (args) => ({
                path: args.path,
                external: true,
              }));
            },
          },
        ],
      });

      fs.writeFileSync(path.join(outDir, 'package.json'), '{"type":"module"}\n', 'utf8');
    }
  }

  // 3. Bundle VS Code extension entrypoint into dist/extension.js (CommonJS)
  const extensionEntry = path.join(srcDir, 'extension.ts');
  if (fs.existsSync(extensionEntry)) {
    await esbuild.build({
      entryPoints: [extensionEntry],
      outfile: path.join(distDir, 'extension.js'),
      bundle: true,
      format: 'cjs',
      platform: 'node',
      target: 'node18',
      external: ['vscode'],
      sourcemap: true,
      minify: false,
    });
  } else {
    console.log('Note: src/extension.ts not present yet; built out/*.js and dist/player.html.');
  }

  // 4. Optionally package a valid OPC .vsix archive when invoked with --vsix
  if (process.argv.includes('--vsix')) {
    await packageVsix();
  }
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildContentTypesXml() {
  return (
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
      '  <Default Extension=".json" ContentType="application/json"/>',
      '  <Default Extension=".js" ContentType="application/javascript"/>',
      '  <Default Extension=".html" ContentType="text/html"/>',
      '  <Default Extension=".md" ContentType="text/markdown"/>',
      '  <Default Extension=".png" ContentType="image/png"/>',
      '  <Default Extension=".svg" ContentType="image/svg+xml"/>',
      '  <Default Extension=".txt" ContentType="text/plain"/>',
      '  <Default Extension=".vsixmanifest" ContentType="text/xml"/>',
      '  <Override PartName="/extension/LICENSE" ContentType="text/plain"/>',
      '</Types>',
    ].join('\n') + '\n'
  );
}

function buildVsixManifest(pkg) {
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : (pkg.repository?.url ?? '');
  const tags = Array.isArray(pkg.keywords) ? pkg.keywords.join(',') : '';
  const categories = Array.isArray(pkg.categories) ? pkg.categories.join(',') : '';
  const engine = pkg.engines?.vscode ?? '^1.85.0';
  const iconRel = pkg.icon ? `extension/${pkg.icon}` : 'extension/media/icon.png';

  return (
    [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">',
      '  <Metadata>',
      `    <Identity Language="en-US" Id="${xmlEscape(pkg.name)}" Version="${xmlEscape(pkg.version)}" Publisher="${xmlEscape(pkg.publisher)}"/>`,
      `    <DisplayName>${xmlEscape(pkg.displayName || pkg.name)}</DisplayName>`,
      `    <Description xml:space="preserve">${xmlEscape(pkg.description || '')}</Description>`,
      `    <Tags>${xmlEscape(tags)}</Tags>`,
      `    <Categories>${xmlEscape(categories)}</Categories>`,
      '    <GalleryFlags>Public</GalleryFlags>',
      '    <Properties>',
      `      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xmlEscape(engine)}"/>`,
      '      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value=""/>',
      '      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value=""/>',
      '      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui,workspace"/>',
      '      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value=""/>',
      `      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${xmlEscape(repoUrl)}"/>`,
      `      <Property Id="Microsoft.VisualStudio.Services.Links.Getstarted" Value="${xmlEscape(repoUrl)}"/>`,
      `      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${xmlEscape(repoUrl)}"/>`,
      '    </Properties>',
      '    <License>extension/LICENSE</License>',
      `    <Icon>${xmlEscape(iconRel)}</Icon>`,
      '  </Metadata>',
      '  <Installation>',
      '    <InstallationTarget Id="Microsoft.VisualStudio.Code"/>',
      '  </Installation>',
      '  <Dependencies/>',
      '  <Assets>',
      '    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>',
      '    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>',
      '    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>',
      `    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="${xmlEscape(iconRel)}" Addressable="true"/>`,
      '  </Assets>',
      '</PackageManifest>',
    ].join('\n') + '\n'
  );
}

async function packageVsix() {
  const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
  const { ZipWriter } = await import(pathToFileURL(path.join(outDir, 'zip.js')).href);

  const files = [
    { entry: 'extension/package.json', src: path.join(rootDir, 'package.json'), compress: true },
    { entry: 'extension/README.md', src: path.join(rootDir, 'README.md'), compress: true },
    { entry: 'extension/LICENSE', src: path.join(repoRoot, 'LICENSE'), compress: true },
    { entry: 'extension/PRIVACY.md', src: path.join(repoRoot, 'PRIVACY.md'), compress: true },
    { entry: 'extension/THIRD_PARTY_NOTICES.md', src: path.join(repoRoot, 'THIRD_PARTY_NOTICES.md'), compress: true },
    { entry: 'extension/media/icon.png', src: path.join(rootDir, 'media', 'icon.png'), compress: false },
    { entry: 'extension/media/activity-icon.svg', src: path.join(rootDir, 'media', 'activity-icon.svg'), compress: true },
    { entry: 'extension/dist/extension.js', src: path.join(distDir, 'extension.js'), compress: true },
    { entry: 'extension/dist/player.html', src: path.join(distDir, 'player.html'), compress: true },
  ];

  for (const item of files) {
    if (!fs.existsSync(item.src)) {
      throw new Error(`Missing required VSIX asset: ${item.src}`);
    }
  }

  const outFile = path.join(rootDir, `${pkg.name}-${pkg.version}.vsix`);
  const tmpFile = path.join(rootDir, `.${pkg.name}-${crypto.randomBytes(6).toString('hex')}.vsix.part`);
  const now = new Date();

  try {
    const fd = fs.openSync(tmpFile, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o644);
    try {
      const zip = new ZipWriter(fd);
      zip.addEntry('[Content_Types].xml', Buffer.from(buildContentTypesXml(), 'utf8'), {
        compress: true,
        mtime: now,
      });
      zip.addEntry('extension.vsixmanifest', Buffer.from(buildVsixManifest(pkg), 'utf8'), {
        compress: true,
        mtime: now,
      });
      for (const item of files) {
        const stat = fs.statSync(item.src);
        const data = fs.readFileSync(item.src);
        zip.addEntry(item.entry, data, { compress: item.compress, mtime: stat.mtime });
      }
      zip.finish();
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpFile, outFile);
    console.log(`Packaged ${path.basename(outFile)} (${fs.statSync(outFile).size} bytes)`);
  } finally {
    if (fs.existsSync(tmpFile)) {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
