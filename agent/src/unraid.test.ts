import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverRoots } from './security.js';
import { readTemplate, patchTemplate, restoreBackup, cleanPath } from './unraid.js';

describe('unraid handlers', () => {
  it('patches XML template with backup and restores it cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'uw-unraid-'));
    try {
      const templates = path.join(tmp, 'templates');
      const cache = path.join(tmp, 'cache');
      fs.mkdirSync(templates);
      fs.mkdirSync(cache);

      const originalXml = `<Container version="2">\n  <Name>plex</Name>\n  <ExtraParams></ExtraParams>\n</Container>\n`;
      fs.writeFileSync(path.join(templates, 'my-plex.xml'), originalXml, 'utf8');

      const roots = discoverRoots({
        templatesDir: templates,
        sharesDir: path.join(tmp, 'shares'),
        bootConfigDir: path.join(tmp, 'boot-config'),
        cacheDir: cache,
        appdataDir: path.join(tmp, 'appdata'),
        extraAllowedDirs: [],
      });

      const readRes = await readTemplate('plex', roots);
      assert.equal(readRes.content, originalXml);

      const patchRes = await patchTemplate(
        {
          name: 'plex',
          expected_sha256: readRes.sha256,
          replacements: [
            { find: '<ExtraParams></ExtraParams>', replace: '<ExtraParams>--memory=4g</ExtraParams>' },
          ],
        },
        roots,
      );

      assert.ok(patchRes.backup_path.includes('my-plex.xml.bak.'));
      const afterPatch = await readTemplate('plex', roots);
      assert.ok(afterPatch.content.includes('--memory=4g'));

      await restoreBackup({ backup_path: patchRes.backup_path, target_path: patchRes.path }, roots);
      const afterRestore = await readTemplate('plex', roots);
      assert.equal(afterRestore.content, originalXml);

      // Test cleanPath on cache subdir
      const transcodeDir = path.join(cache, 'transcode');
      fs.mkdirSync(transcodeDir);
      fs.writeFileSync(path.join(transcodeDir, 'chunk1.ts'), 'abc123');
      const cleanRes = await cleanPath({ path: '/mnt/cache/transcode', only_contents: true }, roots);
      assert.equal(cleanRes.files_removed, 1);
      assert.ok(fs.existsSync(transcodeDir));
      assert.equal(fs.readdirSync(transcodeDir).length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
