/**
 * 复刻 Python random.Random（MT19937）的行为，使模拟航班 / 酒店数据与 Python 版逐条一致。
 *
 * Python 版用 md5 生成种子：random.Random(int(md5(key)[:16], 16))。这里实现：
 * - 以大整数播种（init_by_array，32 位小端分段）
 * - random()、getrandbits(k≤32)、_randbelow、randrange（含步长）、randint、choice、uniform
 * 语义均按 CPython 3.12 的 Lib/random.py 与 Modules/_randommodule.c。
 */

const N = 624;
const M = 397;

export class PyRandom {
	private readonly mt = new Uint32Array(N);
	private index = N + 1;

	constructor(seed: bigint) {
		this.seedByArray(keyWords(seed));
	}

	/** 与 Python 版相同的播种方式：md5 十六进制的前 16 位作为整数种子。 */
	static fromParts(...parts: Array<string | number>): PyRandom {
		const hex = md5Hex(parts.map(String).join("|"));
		return new PyRandom(BigInt(`0x${hex.slice(0, 16)}`));
	}

	random(): number {
		const a = this.uint32() >>> 5;
		const b = this.uint32() >>> 6;
		return (a * 67_108_864 + b) * (1 / 9_007_199_254_740_992);
	}

	uniform(a: number, b: number): number {
		return a + (b - a) * this.random();
	}

	randint(a: number, b: number): number {
		return this.randrange(a, b + 1);
	}

	randrange(start: number, stop: number, step = 1): number {
		if (step === 1) {
			return start + this.randbelow(stop - start);
		}
		const n = Math.floor((stop - start + step - 1) / step);
		return start + step * this.randbelow(n);
	}

	choice<T>(items: ReadonlyArray<T>): T {
		const item = items[this.randbelow(items.length)];
		if (item === undefined) {
			throw new RangeError("choice 的序列为空");
		}
		return item;
	}

	private randbelow(n: number): number {
		const k = 32 - Math.clz32(n);
		let r = this.getrandbits(k);
		while (r >= n) {
			r = this.getrandbits(k);
		}
		return r;
	}

	private getrandbits(k: number): number {
		return this.uint32() >>> (32 - k);
	}

	private uint32(): number {
		const mt = this.mt;
		if (this.index >= N) {
			for (let kk = 0; kk < N; kk++) {
				const y = (mt[kk] & 0x80_00_00_00) | (mt[(kk + 1) % N] & 0x7f_ff_ff_ff);
				mt[kk] = mt[(kk + M) % N] ^ (y >>> 1) ^ (y & 1 ? 0x99_08_b0_df : 0);
			}
			this.index = 0;
		}
		let y = mt[this.index++];
		y ^= y >>> 11;
		y ^= (y << 7) & 0x9d_2c_56_80;
		y ^= (y << 15) & 0xef_c6_00_00;
		y ^= y >>> 18;
		return y >>> 0;
	}

	private initGenrand(s: number): void {
		const mt = this.mt;
		mt[0] = s >>> 0;
		for (let i = 1; i < N; i++) {
			const prev = mt[i - 1];
			mt[i] = (Math.imul(1_812_433_253, prev ^ (prev >>> 30)) + i) >>> 0;
		}
		this.index = N;
	}

	private seedByArray(key: Array<number>): void {
		const mt = this.mt;
		this.initGenrand(19_650_218);
		let i = 1;
		let j = 0;
		for (let k = Math.max(N, key.length); k > 0; k--) {
			const prev = mt[i - 1];
			mt[i] = ((mt[i] ^ Math.imul(prev ^ (prev >>> 30), 1_664_525)) + key[j] + j) >>> 0;
			i++;
			j++;
			if (i >= N) {
				mt[0] = mt[N - 1];
				i = 1;
			}
			if (j >= key.length) {
				j = 0;
			}
		}
		for (let k = N - 1; k > 0; k--) {
			const prev = mt[i - 1];
			mt[i] = ((mt[i] ^ Math.imul(prev ^ (prev >>> 30), 1_566_083_941)) - i) >>> 0;
			i++;
			if (i >= N) {
				mt[0] = mt[N - 1];
				i = 1;
			}
		}
		mt[0] = 0x80_00_00_00;
	}
}

/** 大整数 → 32 位小端分段（与 CPython random_seed 一致：0 记作 [0]）。 */
function keyWords(seed: bigint): Array<number> {
	let n = seed < 0n ? -seed : seed;
	if (n === 0n) {
		return [0];
	}
	const words: Array<number> = [];
	while (n > 0n) {
		words.push(Number(n & 0xff_ff_ff_ffn));
		n >>= 32n;
	}
	return words;
}

// ---------------------------------------------------------------- md5（RFC 1321）
// Workers 的 crypto.subtle 是异步接口，这里只为生成种子，纯 TS 实现可保持同步调用

const SHIFTS = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Array.from(
	{ length: 64 },
	(_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0,
);

export function md5Hex(text: string): string {
	const bytes = new TextEncoder().encode(text);
	const bitLength = bytes.length * 8;
	const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) * 64);
	padded.set(bytes);
	padded[bytes.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, bitLength >>> 0, true);
	view.setUint32(padded.length - 4, Math.floor(bitLength / 2 ** 32), true);

	let a0 = 0x67_45_23_01;
	let b0 = 0xef_cd_ab_89;
	let c0 = 0x98_ba_dc_fe;
	let d0 = 0x10_32_54_76;
	for (let offset = 0; offset < padded.length; offset += 64) {
		let [a, b, c, d] = [a0, b0, c0, d0];
		for (let i = 0; i < 64; i++) {
			const round = i >> 4;
			let f: number;
			let g: number;
			if (round === 0) {
				f = (b & c) | (~b & d);
				g = i;
			} else if (round === 1) {
				f = (d & b) | (~d & c);
				g = (5 * i + 1) % 16;
			} else if (round === 2) {
				f = b ^ c ^ d;
				g = (3 * i + 5) % 16;
			} else {
				f = c ^ (b | ~d);
				g = (7 * i) % 16;
			}
			const shift = SHIFTS[round * 4 + (i % 4)] ?? 0;
			const sum = (a + f + (K[i] ?? 0) + view.getUint32(offset + g * 4, true)) >>> 0;
			a = d;
			d = c;
			c = b;
			b = (b + ((sum << shift) | (sum >>> (32 - shift)))) >>> 0;
		}
		a0 = (a0 + a) >>> 0;
		b0 = (b0 + b) >>> 0;
		c0 = (c0 + c) >>> 0;
		d0 = (d0 + d) >>> 0;
	}
	const out = new DataView(new ArrayBuffer(16));
	[a0, b0, c0, d0].forEach((v, i) => {
		out.setUint32(i * 4, v, true);
	});
	return Array.from(new Uint8Array(out.buffer), (byte) => byte.toString(16).padStart(2, "0")).join(
		"",
	);
}
