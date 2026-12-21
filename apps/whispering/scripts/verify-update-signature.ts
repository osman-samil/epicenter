/**
 * Checks an installer's update signature as installed apps will: against the
 * public key in tauri.conf.json. Exits with an error if they'd refuse it.
 *
 * Usage: bun verify-update-signature.ts <installer> [signature file]
 *
 * Tauri signs in minisign's format, wrapped in base64: a key ID and an
 * Ed25519 signature of the file's BLAKE2b hash, then a second signature that
 * covers the first one and the trusted comment.
 */
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';

const [installer, signatureFile = `${installer}.sig`] = process.argv.slice(2);
if (!installer) throw new Error('Which installer?');

const { plugins } = JSON.parse(
	readFileSync(
		new URL('../src-tauri/tauri.conf.json', import.meta.url),
		'utf8',
	),
);
/** The lines of a minisign file, which Tauri stores as base64 */
const linesOf = (wrapped: string) =>
	Buffer.from(wrapped, 'base64').toString('utf8').split(/\r?\n/);

// Algorithm (2 bytes), key ID (8), key (32)
const publicKey = Buffer.from(
	linesOf(plugins.updater.pubkey)[1] ?? '',
	'base64',
);
// Algorithm (2 bytes), key ID (8), signature (64)
const [, first = '', comment = '', second = ''] = linesOf(
	readFileSync(signatureFile, 'utf8'),
);
const signature = Buffer.from(first, 'base64');
const trusted = comment.replace(/^trusted comment: /, '');

if (publicKey.length !== 42 || signature.length !== 74)
	throw new Error('Not a minisign public key and signature.');
if (signature.toString('latin1', 0, 2) !== 'ED')
	throw new Error('Not a signature of the BLAKE2b hash.');
if (!signature.subarray(2, 10).equals(publicKey.subarray(2, 10)))
	throw new Error('Signed with another key than the one in tauri.conf.json.');

const key = createPublicKey({
	// An Ed25519 public key's fixed DER header, then the key
	key: Buffer.concat([
		Buffer.from('302a300506032b6570032100', 'hex'),
		publicKey.subarray(10),
	]),
	format: 'der',
	type: 'spki',
});
const hash = createHash('blake2b512').update(readFileSync(installer)).digest();
if (!verify(null, hash, key, signature.subarray(10)))
	throw new Error("The signature isn't this file's.");
if (
	!verify(
		null,
		Buffer.concat([signature.subarray(10), Buffer.from(trusted)]),
		key,
		Buffer.from(second, 'base64'),
	)
)
	throw new Error("The trusted comment isn't the signed one.");

console.log(`Signed with the app's key (${trusted.replaceAll('\t', ', ')}).`);
