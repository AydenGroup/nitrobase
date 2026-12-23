import { describe, expect, it } from "vitest";
import {
	judgeUpload,
	localHashCommand,
	parseLocalHash,
	parseUploadListing,
	uploadVerifyArgs,
} from "./upload-verify";

const MD5 = "03fce2d3e675cf377bad16c686409830";
const OTHER = "ffffe2d3e675cf377bad16c686409830";

/** Real `rclone lsjson --stat --no-mimetype --hash --hash-type md5` output (1.71.1). */
const listing = (size: number, md5?: string) =>
	JSON.stringify(
		{
			Path: "a.bin",
			Name: "a.bin",
			Size: size,
			ModTime: "2026-12-23T20:45:50.579742990Z",
			IsDir: false,
			...(md5 !== undefined ? { Hashes: { md5 } } : {}),
		},
		null,
		"\t",
	);

describe("uploadVerifyArgs", () => {
	it("stats the exact object, with a hash only when asked", () => {
		expect(uploadVerifyArgs("dest:b/k.enc", "md5")).toEqual([
			"lsjson",
			"--stat",
			"--no-mimetype",
			"--hash",
			"--hash-type",
			"md5",
			"dest:b/k.enc",
		]);
		expect(uploadVerifyArgs("dest:b/k.enc", null)).toEqual([
			"lsjson",
			"--stat",
			"--no-mimetype",
			"dest:b/k.enc",
		]);
	});
});

describe("local hash", () => {
	it("quotes the file and reads md5sum / sha1sum output", () => {
		expect(localHashCommand("/w/a b", "sha1")).toBe(
			"sha1sum '/w/a b' | cut -d' ' -f1",
		);
		expect(parseLocalHash(`${MD5.toUpperCase()}\n`, "md5")).toBe(MD5);
		expect(parseLocalHash("", "md5")).toBeNull();
		expect(parseLocalHash(MD5, "sha1")).toBeNull();
	});
});

describe("parseUploadListing", () => {
	it("reads size and hash; an empty or odd hash is unknown", () => {
		expect(parseUploadListing(listing(3000, MD5), "md5")).toEqual({
			size: 3000,
			hash: MD5,
		});
		expect(parseUploadListing(listing(3000, ""), "md5")).toEqual({
			size: 3000,
		});
		// A multipart ETag is never taken for an MD5.
		expect(parseUploadListing(listing(3000, `${MD5}-3`), "md5")).toEqual({
			size: 3000,
		});
		expect(parseUploadListing(listing(3000), null)).toEqual({ size: 3000 });
	});

	it("refuses folders, several objects and garbage", () => {
		expect(
			parseUploadListing(JSON.stringify({ Size: -1, IsDir: true }), null),
		).toBeNull();
		expect(
			parseUploadListing(JSON.stringify([{ Size: 1 }, { Size: 2 }]), null),
		).toBeNull();
		expect(parseUploadListing(JSON.stringify([{ Size: 7 }]), null)).toEqual({
			size: 7,
		});
		expect(parseUploadListing("not json", null)).toBeNull();
		expect(parseUploadListing(JSON.stringify({ Size: "7" }), null)).toBeNull();
	});
});

describe("judgeUpload", () => {
	const base = { exitCode: 0, stderr: "" };

	it("match: size and hash", () => {
		expect(
			judgeUpload({
				...base,
				expected: { size: 3000, hash: MD5 },
				hash: "md5",
				stdout: listing(3000, MD5),
			}),
		).toEqual({ status: "verified", hash: true });
	});

	it("match on size when the remote reports no hash", () => {
		expect(
			judgeUpload({
				...base,
				expected: { size: 3000, hash: MD5 },
				hash: "md5",
				stdout: listing(3000, ""),
			}),
		).toEqual({ status: "verified", hash: false });
	});

	it("size mismatch", () => {
		expect(
			judgeUpload({
				...base,
				expected: { size: 3000, hash: MD5 },
				hash: "md5",
				stdout: listing(2999, MD5),
			}),
		).toEqual({
			status: "mismatch",
			expected: `3000 B, md5 ${MD5}`,
			actual: `2999 B, md5 ${MD5}`,
		});
	});

	it("hash mismatch with the same size", () => {
		expect(
			judgeUpload({
				...base,
				expected: { size: 3000, hash: MD5 },
				hash: "md5",
				stdout: listing(3000, OTHER),
			}),
		).toEqual({
			status: "mismatch",
			expected: `3000 B, md5 ${MD5}`,
			actual: `3000 B, md5 ${OTHER}`,
		});
	});

	it("an object missing after the upload is a mismatch", () => {
		expect(
			judgeUpload({
				expected: { size: 3000 },
				hash: null,
				exitCode: 3,
				stdout: "",
				stderr:
					"2026/12/23 20:45:50 NOTICE: Failed to lsjson: directory not found",
			}),
		).toEqual({ status: "mismatch", expected: "3000 B", actual: "missing" });
	});

	it("a bucket remote's placeholder directory for a missing key is a mismatch", () => {
		// rclone 1.71 against MinIO: exit 0, a directory with Size -1.
		expect(
			judgeUpload({
				expected: { size: 3000, hash: MD5 },
				hash: "md5",
				exitCode: 0,
				stdout: JSON.stringify({ Path: "", Name: "", Size: -1, IsDir: true }),
				stderr: "",
			}),
		).toEqual({
			status: "mismatch",
			expected: `3000 B, md5 ${MD5}`,
			actual: "missing",
		});
	});

	it("a listing failure leaves the upload unverified (not failed)", () => {
		for (const stderr of [
			"Failed to lsjson: dial tcp 10.0.0.1:9000: connection refused",
			"Failed to lsjson: AccessDenied: Access Denied status code: 403",
			"",
		]) {
			expect(
				judgeUpload({
					expected: { size: 3000 },
					hash: null,
					exitCode: 1,
					stdout: "",
					stderr,
				}).status,
			).toBe("unverified");
		}
		expect(
			judgeUpload({
				...base,
				expected: { size: 3000 },
				hash: null,
				stdout: "<html>",
			}),
		).toEqual({ status: "unverified", detail: "unreadable listing" });
	});
});
