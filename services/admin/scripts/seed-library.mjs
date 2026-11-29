#!/usr/bin/env node
/**
 * Loads the staff training articles (docs/staff-training/*.txt) into the staff
 * Library (admin table, ARTICLE#<id> / META, GSI1 LIBRARY), and records each
 * create/update in the Audit log like the Library page does.
 *
 * Re-runnable: each file has a fixed article id (from its file name), so a
 * second run updates the article instead of adding a copy. Articles whose text
 * has not changed are skipped. Articles staff wrote themselves are untouched.
 *
 * Usage (from services/admin, with AWS SSO logged in):
 *   $env:AWS_PROFILE='merchos-admin'; $env:AWS_REGION='eu-west-1'
 *   $pool = aws ssm get-parameter --name /merch-os/dev/cognito/tenant-pool-id --query Parameter.Value --output text
 *   node scripts/seed-library.mjs --env dev --pool $pool --by admin@merchos.co.za [--dry-run]
 *   (production: AWS_PROFILE=merchos-prod, /merch-os/production/..., --env production)
 *
 * File format:
 *   Title: ...
 *   Category: <library category id>
 *   Pinned: yes|no
 *   ---
 *   <article text, plain, line breaks kept>
 */
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { CognitoIdentityProviderClient, ListUsersCommand } from '@aws-sdk/client-cognito-identity-provider';

// Must match LIBRARY_CATEGORIES in lib/library.ts.
const CATEGORIES = ['marketplace-rules', 'helping-sellers', 'policies', 'replies', 'product-guide', 'selling'];

const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const env = arg('--env');
const byEmail = arg('--by');
// The staff user pool (SSM /merch-os/<env>/cognito/tenant-pool-id).
const poolId = arg('--pool');
const dryRun = args.includes('--dry-run');
if (!env || !/^[a-z]+$/.test(env) || !byEmail || !/^[\w-]+_[A-Za-z0-9]+$/.test(poolId ?? '')) {
  console.error('Usage: node scripts/seed-library.mjs --env dev|production --pool eu-west-1_XXXX --by admin@merchos.co.za [--dry-run]');
  process.exit(1);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const docsDir = path.resolve(here, '..', '..', '..', 'docs', 'staff-training');
const table = `merch-os-admin-${env}`;

/** A stable UUID-shaped id from the file name (v4 layout, so the API accepts it). */
function articleId(fileName) {
  const h = createHash('sha256').update(`merchos-staff-training:${fileName}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function parse(fileName) {
  const raw = readFileSync(path.join(docsDir, fileName), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const sep = raw.indexOf('\n---\n');
  if (sep < 0) throw new Error(`${fileName}: missing "---" line`);
  const head = Object.fromEntries(
    raw
      .slice(0, sep)
      .split('\n')
      .map((l) => l.match(/^(\w+):\s*(.*)$/))
      .filter(Boolean)
      .map((m) => [m[1].toLowerCase(), m[2].trim()])
  );
  const body = raw.slice(sep + 5).trim();
  const title = head.title ?? '';
  const category = head.category ?? '';
  if (title.length < 3 || title.length > 140) throw new Error(`${fileName}: title must be 3-140 characters`);
  if (!CATEGORIES.includes(category)) throw new Error(`${fileName}: unknown category "${category}"`);
  if (!body || body.length > 20000) throw new Error(`${fileName}: text must be 1-20,000 characters`);
  if (/[\u2013\u2014]/.test(title + body)) throw new Error(`${fileName}: contains a long dash`);
  if (/\bAI\b/.test(title + body)) throw new Error(`${fileName}: contains the word "AI"`);
  return { title, category, body, pinned: /^yes$/i.test(head.pinned ?? '') };
}

const users = await new CognitoIdentityProviderClient({}).send(
  new ListUsersCommand({ UserPoolId: poolId, Filter: `email = "${byEmail.replace(/"/g, '')}"`, Limit: 1 })
);
const by = users.Users?.[0]?.Attributes?.find((a) => a.Name === 'sub')?.Value;
if (!by) {
  console.error(`No staff user with email ${byEmail} in ${env}.`);
  process.exit(1);
}

const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
const files = readdirSync(docsDir).filter((f) => f.endsWith('.txt')).sort();
const now = new Date();
let created = 0;
let updated = 0;
let same = 0;

for (const [i, file] of files.entries()) {
  const input = parse(file);
  const id = articleId(file);
  const key = { PK: `ARTICLE#${id}`, SK: 'META' };
  const existing = (await doc.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))).Item;
  if (existing && existing.title === input.title && existing.category === input.category && existing.body === input.body && existing.pinned === input.pinned) {
    same++;
    console.log(`  = ${file}`);
    continue;
  }
  // Space the times by a second so the list keeps the file order (newest first = file 01 first).
  const at = new Date(now.getTime() + (files.length - i) * 1000).toISOString();
  const article = existing
    ? { ...existing, ...input, updatedAt: at, updatedBy: by }
    : { ...input, articleId: id, createdAt: at, createdBy: by, updatedAt: at, updatedBy: by };
  delete article.PK;
  delete article.SK;
  delete article.GSI1PK;
  delete article.GSI1SK;
  const action = existing ? 'article-updated' : 'article-created';
  console.log(`  ${existing ? '~' : '+'} ${file} -> ${input.title}${dryRun ? ' (dry run)' : ''}`);
  if (dryRun) continue;
  await doc.send(new PutCommand({ TableName: table, Item: { ...key, ...article, GSI1PK: 'LIBRARY', GSI1SK: at } }));
  // Same audit record the Library page writes (lib/audit.ts recordAudit).
  await doc.send(
    new PutCommand({
      TableName: table,
      Item: {
        PK: `REF#ARTICLE#${id}`,
        SK: `AUDIT#${at}#${randomBytes(4).toString('hex')}`,
        at,
        action,
        by,
        byRole: 'Admin',
        ref: `ARTICLE#${id}`,
        subjectLabel: `Library: ${input.title}`,
        GSI1PK: 'AUDIT',
        GSI1SK: at,
      },
    })
  );
  if (existing) updated++;
  else created++;
}
console.log(`Done (${env}): ${created} added, ${updated} updated, ${same} unchanged${dryRun ? ', dry run (nothing written)' : ''}.`);
