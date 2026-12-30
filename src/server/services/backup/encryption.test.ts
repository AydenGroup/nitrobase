import { spawnSync } from "node:child_process";
import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	ARCHIVE_ENCRYPTION_SCHEMES,
	archiveExtension,
	archiveFileName,
	BACKUP_KEY_ENV,
	backupKeyId,
	decryptStage,
	encryptStage,
	generateBackupKey,
	isArchiveEncryptionId,
	isBackupKey,
	keyFromStdinPrelude,
	keyInput,
	recoveryCommands,
} from "./encryption";
import { opensslEncrypt } from "./openssl";

const SCHEME = "aes-256-cbc-pbkdf2-v1" as const;
const { iterations } = ARCHIVE_ENCRYPTION_SCHEMES[SCHEME];

/** `openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 -iter N` in Node. */
function decrypt(data: Buffer, password: string) {
	expect(data.subarray(0, 8).toString()).toBe("Salted__");
	const derived = pbkdf2Sync(
		password,
		data.subarray(8, 16),
		iterations,
		48,
		"sha256",
	);
	const decipher = createDecipheriv(
		"aes-256-cbc",
		derived.subarray(0, 32),
		derived.subarray(32, 48),
	);
	return Buffer.concat([decipher.update(data.subarray(16)), decipher.final()]);
}

/** Run a script like the tools container does: key on stdin, data via files. */
function sh(script: string, input: string) {
	return spawnSync("bash", ["-c", script], {
		input,
		maxBuffer: 64 * 1024 * 1024,
	});
}

const opensslWorks =
	process.platform !== "win32" &&
	spawnSync("bash", [
		"-c",
		"set -o pipefail; echo x | NITROBASE_BACKUP_KEY=ab openssl enc -aes-256-cbc -pbkdf2 -md sha256 -iter 1 -pass env:NITROBASE_BACKUP_KEY -salt >/dev/null",
	]).status === 0;

describe("backup key", () => {
	it("is 256 random bits in hex, named by a non-reversible id", () => {
		const key = generateBackupKey();
		expect(isBackupKey(key)).toBe(true);
		expect(generateBackupKey()).not.toBe(key);
		expect(backupKeyId(key)).toMatch(/^[a-f0-9]{16}$/);
		expect(backupKeyId(key)).toBe(backupKeyId(key));
		expect(key).not.toContain(backupKeyId(key));
		expect(isBackupKey("AB".repeat(32))).toBe(false);
		expect(() => keyInput("not a key")).toThrow();
		expect(keyInput(key)).toBe(`${key}\n`);
	});
});

describe("scheme registry and file names", () => {
	it("names stored archives after their scheme", () => {
		expect(isArchiveEncryptionId(SCHEME)).toBe(true);
		expect(isArchiveEncryptionId("rot13")).toBe(false);
		expect(archiveFileName(null)).toBe("archive.tar.zst");
		expect(archiveFileName(SCHEME)).toBe("archive.tar.zst.enc");
		expect(archiveExtension(SCHEME)).toBe(".tar.zst.enc");
	});

	it("never puts the key in a command: only an env var name", () => {
		for (const stage of [encryptStage(SCHEME), decryptStage(SCHEME, "/f")]) {
			expect(stage).toContain(`-pass env:${BACKUP_KEY_ENV}`);
			expect(stage).toContain(`-iter ${iterations}`);
		}
		const kit = recoveryCommands(SCHEME, "demo.tar.zst.enc");
		expect(kit.decrypt).toBe(
			`openssl enc -d -aes-256-cbc -pbkdf2 -md sha256 -iter ${iterations} -pass env:NITROBASE_BACKUP_KEY -in demo.tar.zst.enc -out demo.tar.zst`,
		);
		expect(kit.extract).toContain("zstd -dc demo.tar.zst | tar -xf -");
	});
});

describe.skipIf(!opensslWorks)("round trip with the real openssl", () => {
	const key = generateBackupKey();
	const plain = Buffer.from("tar.zst bytes ".repeat(5000));

	it("decrypts what the encrypt stage writes (key read from stdin)", () => {
		const script = `${keyFromStdinPrelude()}; printf %s ${JSON.stringify(plain.toString())} | ${encryptStage(SCHEME)}`;
		const out = sh(script, keyInput(key));
		expect(out.status, out.stderr.toString()).toBe(0);
		expect(decrypt(out.stdout, key)).toEqual(plain);
	});

	it("the decrypt stage reads Node's openssl-format output; a wrong key fails", () => {
		const encrypted = opensslEncrypt(plain, key, iterations);
		const file = path.join(tmpdir(), `nitrobase-enc-test-${process.pid}.enc`);
		writeFileSync(file, encrypted);
		try {
			const ok = sh(
				`${keyFromStdinPrelude()}; ${decryptStage(SCHEME, file)}`,
				keyInput(key),
			);
			expect(ok.status, ok.stderr.toString()).toBe(0);
			expect(ok.stdout).toEqual(plain);
			const wrong = sh(
				`${keyFromStdinPrelude()}; ${decryptStage(SCHEME, file)} | cat`,
				keyInput(generateBackupKey()),
			);
			expect(wrong.status).not.toBe(0);
			const none = sh(
				`${keyFromStdinPrelude()}; ${decryptStage(SCHEME, file)}`,
				"",
			);
			expect(none.status).toBe(64);
		} finally {
			rmSync(file, { force: true });
		}
	});
});
