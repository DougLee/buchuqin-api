import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NightAdminController } from '../night/night-admin.controller';

const API_ROOT = join(__dirname, '..', '..');
const SRC_ROOT = join(API_ROOT, 'src');

function walkTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts'))
      out.push(full);
  }
  return out;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

describe('Executable prose invariants (replaces unstructured architecture/ADR rules)', () => {
  const sourceFiles = walkTs(SRC_ROOT);

  it('ADR-0004: no mock directory, test-login, mock-login, or ALLOW_TEST_LOGIN backdoors in production src', () => {
    expect(existsSync(join(SRC_ROOT, 'mock'))).toBe(false);
    for (const file of sourceFiles) {
      const code = stripComments(readFileSync(file, 'utf8'));
      expect({
        file: relative(API_ROOT, file),
        hasBackdoor: /@(?:Post|Get|All)\(['"`][^'"`]*(?:test-login|mock-login)|ALLOW_TEST_LOGIN|mock:\s*true/.test(
          code,
        ),
      }).toEqual({ file: relative(API_ROOT, file), hasBackdoor: false });
    }
  });

  it('ADR-0003: FilesController keeps 5MB limit, bitmap MIME whitelist (no SVG), and lazy COS client', () => {
    const filesCtrl = readFileSync(
      join(SRC_ROOT, 'files/files.controller.ts'),
      'utf8',
    );
    expect(filesCtrl).toMatch(/MAX_IMAGE_SIZE\s*=\s*5\s*\*\s*1024\s*\*\s*1024/);
    expect(filesCtrl).not.toMatch(/image\/svg\+xml/);
    expect(filesCtrl).toMatch(/cosClient\s*\?\?=\s*new COS/);
  });

  it('API ADR-0001: Organization schema stores multi-tenant WeChat credentials and nightEnabled gate', () => {
    const schema = readFileSync(
      join(API_ROOT, 'prisma/schema.prisma'),
      'utf8',
    );
    const orgBlock = schema.match(/model Organization \{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(orgBlock).toContain('nightEnabled');
    expect(orgBlock).toMatch(/wx|merchant|appId/i);
  });

  it('Night role boundary: night controllers & services never grant intern-building-manager management access', () => {
    const targets = [
      'src/night/night-admin.service.ts',
      'src/night/night-rider.controller.ts',
      'src/night/night-rider-badge.controller.ts',
      'src/night/night-rider.service.ts',
      'src/night/night-inventory.service.ts',
      'src/night/night-order.service.ts',
    ];
    for (const rel of targets) {
      const code = stripComments(readFileSync(join(API_ROOT, rel), 'utf8'));
      expect({
        file: rel,
        mentionsIntern: /intern-building-manager/.test(code),
      }).toEqual({ file: rel, mentionsIntern: false });
    }
  });

  it('Daytime fulfillment invariant: available task pool blocks both formal and intern building managers', () => {
    const ctrl = stripComments(
      readFileSync(join(SRC_ROOT, 'fulfillment/fulfillment.controller.ts'), 'utf8'),
    );
    expect(ctrl).toMatch(/isAnyManagerRole\(r\.user\.role\)/);
  });

  it('NightAdminController: protected by class-level AdminAuthGuard and uses class DTOs on all @Body() params', () => {
    const ctrl = stripComments(
      readFileSync(join(SRC_ROOT, 'night/night-admin.controller.ts'), 'utf8'),
    );
    expect(ctrl).toMatch(/@UseGuards\(AdminAuthGuard\)/);
    // Reject inline object literal @Body() types like `@Body() body: { remark?: string }`
    expect(ctrl).not.toMatch(/@Body\(\)\s+\w+\s*:\s*\{/);
  });

  it('Regex safety: zero double-escaped character classes (/\\\\d/, /\\\\s/, /\\\\w/) inside regex literals in src', () => {
    for (const file of sourceFiles) {
      const code = stripComments(readFileSync(file, 'utf8'));
      // Detect regex literals containing \\d, \\s, \\w (common copy/escape bug that matches literal backslash)
      const matches = code.match(/\/[^/\n]*\\\\[dswDSW][^/\n]*\//g) ?? [];
      expect({
        file: relative(API_ROOT, file),
        badRegexes: matches,
      }).toEqual({ file: relative(API_ROOT, file), badRegexes: [] });
    }
  });

  it('Ablation failure-mode guard: NightAdminController.markPaid enforces class-validator DTO & rejects non-string / >100-char remarks', async () => {
    const paramTypes: Array<new () => object> =
      Reflect.getMetadata(
        'design:paramtypes',
        NightAdminController.prototype,
        'markPaid',
      ) ?? [];
    const dtoCtor = paramTypes[2];
    expect(dtoCtor).toBeDefined();
    expect(dtoCtor).not.toBe(Object);

    const badType = plainToInstance(dtoCtor, { remark: 12345 });
    expect((await validate(badType)).length).toBeGreaterThan(0);

    const tooLong = plainToInstance(dtoCtor, { remark: 'x'.repeat(101) });
    expect((await validate(tooLong)).length).toBeGreaterThan(0);

    const okDto = plainToInstance(dtoCtor, { remark: '财务已打款' });
    expect((await validate(okDto)).length).toBe(0);
  });

  it('ESLint guard: eslint.config.mjs enforces no-useless-escape and bans double-escaped regex classes', () => {
    const eslintCfg = readFileSync(join(API_ROOT, 'eslint.config.mjs'), 'utf8');
    expect(eslintCfg).toMatch(/'no-useless-escape'\s*:\s*'error'/);
    expect(eslintCfg).toMatch(/'no-restricted-syntax'/);
  });
});
