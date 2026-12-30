/**
 * 地方競馬情報サイトの当日オッズファイルの読み取り(Issue #919)。ZIP の中の CSV 1 本(UTF-8・BOM 付き・CRLF)から、平地の単勝・複勝の行だけを拾う。
 * 純関数だけ(Worker・DO・D1 に触れない)。ZIP は中央ディレクトリを読み、方式 0(無圧縮)と 8(deflate)に対応する。
 */
import type { OddsSnapshotHorse } from "./race-day-odds-snapshot";

/** 場の名前 → netkeiba の地方の場コード(平地 14 場。`scripts/keibago-66/common.py` の表からばんえいの帯広ば〈65〉を除いたもの)。 */
export const NAR_VENUE_CODES: Readonly<Record<string, string>> = {
  門別: "30", 盛岡: "35", 水沢: "36", 浦和: "42", 船橋: "43", 大井: "44",
  川崎: "45", 金沢: "46", 笠松: "47", 名古屋: "48", 園田: "50", 姫路: "51",
  高知: "54", 佐賀: "55",
};
/** ばんえい(対象外)。未知の場としても数えず、黙って除く。 */
const BANEI_VENUE = "帯広ば";

/** 圧縮・展開の大きさの上限(バイト)の既定。 */
export const NAR_ODDS_MAX_INFLATED_BYTES = 30 * 1024 * 1024;

export type NarOddsZipErrorKind = "bad-zip" | "bad-csv" | "too-large";

export class NarOddsZipError extends Error {
  constructor(readonly kind: NarOddsZipErrorKind) {
    super(kind);
  }
}

/** race_id(年 + 場コード + 月日 + レース番号 2 桁)。平地の 14 場でない・番号が読めないときは null。 */
export function narRaceIdOf(venue: string, date: string, raceNo: string): string | null {
  const code = Object.hasOwn(NAR_VENUE_CODES, venue) ? NAR_VENUE_CODES[venue] : undefined;
  if (code === undefined || !/^\d{8}$/.test(date) || !/^\d{1,2}$/.test(raceNo)) {
    return null;
  }
  return `${date.slice(0, 4)}${code}${date.slice(4)}${raceNo.padStart(2, "0")}`;
}

export interface NarOddsFile {
  /** race_id → 馬ごとの配列(馬番の昇順)。単勝が 1 頭も読めないレースは入れない。 */
  readonly races: Map<string, OddsSnapshotHorse[]>;
  /** 対応表に無かった場の名前(ばんえいは入れない)。 */
  readonly unknownVenues: string[];
}

async function inflateRaw(data: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const stream = new Blob([data as unknown as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value as Uint8Array;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new NarOddsZipError("too-large");
      }
      chunks.push(chunk);
    }
  } catch (error) {
    throw error instanceof NarOddsZipError ? error : new NarOddsZipError("bad-zip");
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** ZIP の中の最初の `.csv` を展開して返す。 */
async function readCsvEntry(zip: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let end = -1;
  for (let i = zip.byteLength - 22; i >= Math.max(0, zip.byteLength - 22 - 0xffff); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    throw new NarOddsZipError("bad-zip");
  }
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  for (let n = 0; n < count; n += 1) {
    if (at + 46 > zip.byteLength || view.getUint32(at, true) !== 0x02014b50) {
      throw new NarOddsZipError("bad-zip");
    }
    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const inflated = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    if (!name.toLowerCase().endsWith(".csv")) {
      continue;
    }
    if (inflated > maxBytes) {
      throw new NarOddsZipError("too-large");
    }
    if (local + 30 > zip.byteLength || view.getUint32(local, true) !== 0x04034b50) {
      throw new NarOddsZipError("bad-zip");
    }
    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    if (start + compressed > zip.byteLength) {
      throw new NarOddsZipError("bad-zip");
    }
    const data = zip.subarray(start, start + compressed);
    if (method === 0) {
      return data;
    }
    if (method === 8) {
      return inflateRaw(data, maxBytes);
    }
    throw new NarOddsZipError("bad-zip");
  }
  throw new NarOddsZipError("bad-zip");
}

const COLUMNS = ["競馬場", "競走年月日", "レース番号", "賭式", "番号1", "オッズ", "オッズ（最大）", "人気"] as const;

/** 正の数だけ。`0.0`・空・数でないものは null(取れていない値として扱う)。 */
const positive = (text: string | undefined): number | null => {
  const n = text !== undefined && /^\d+(\.\d+)?$/.test(text) ? Number(text) : 0;
  return n > 0 ? n : null;
};

interface HorseValues {
  win: number | null;
  ninki: number | null;
  placeMin: number | null;
  placeMax: number | null;
}

/** 当日オッズファイル(ZIP)を読む。`kaisaiDate` と `競走年月日` が同じ行だけを拾う。形が違えば {@link NarOddsZipError}。 */
export async function parseNarOddsZip(zip: Uint8Array, kaisaiDate: string, options: { readonly maxInflatedBytes?: number } = {}): Promise<NarOddsFile> {
  const lines = new TextDecoder().decode(await readCsvEntry(zip, options.maxInflatedBytes ?? NAR_ODDS_MAX_INFLATED_BYTES)).split("\n");
  const header = (lines[0] ?? "").replace(/\r$/, "").split(",");
  const [iVenue, iDate, iRace, iKind, iNumber, iOdds, iMax, iNinki] = COLUMNS.map((c) => header.indexOf(c)) as [number, number, number, number, number, number, number, number];
  if ([iVenue, iDate, iRace, iKind, iNumber, iOdds, iMax, iNinki].some((i) => i < 0)) {
    throw new NarOddsZipError("bad-csv");
  }
  const found = new Map<string, Map<number, HorseValues>>();
  const unknown = new Set<string>();
  for (const line of lines) {
    // 行の大半は 3 連系なので、分割する前に賭式の名前で絞る。
    if (!line.includes(",単勝,") && !line.includes(",複勝,")) {
      continue;
    }
    const f = line.replace(/\r$/, "").split(",");
    const kind = f[iKind];
    const venue = f[iVenue] ?? "";
    if ((kind !== "単勝" && kind !== "複勝") || venue === BANEI_VENUE) {
      continue;
    }
    if (!Object.hasOwn(NAR_VENUE_CODES, venue)) {
      unknown.add(venue);
      continue;
    }
    const number = f[iNumber] ?? "";
    const raceId = f[iDate] === kaisaiDate ? narRaceIdOf(venue, kaisaiDate, f[iRace] ?? "") : null;
    if (raceId === null || !/^\d{1,2}$/.test(number) || Number(number) === 0) {
      continue;
    }
    const race = found.get(raceId) ?? new Map<number, HorseValues>();
    found.set(raceId, race);
    const horse = race.get(Number(number)) ?? { win: null, ninki: null, placeMin: null, placeMax: null };
    race.set(Number(number), horse);
    if (kind === "単勝") {
      horse.win = positive(f[iOdds]);
      horse.ninki = positive(f[iNinki]);
    } else {
      horse.placeMin = positive(f[iOdds]);
      horse.placeMax = positive(f[iMax]);
    }
  }
  const races = new Map<string, OddsSnapshotHorse[]>();
  for (const [raceId, horses] of found) {
    if ([...horses.values()].every((h) => h.win === null)) {
      continue; // 単勝が 1 頭も読めない(発売前など)
    }
    races.set(
      raceId,
      [...horses.entries()].sort((a, b) => a[0] - b[0]).map(([n, h]): OddsSnapshotHorse => [n, h.win, h.ninki, h.placeMin, h.placeMax, null]),
    );
  }
  return { races, unknownVenues: [...unknown] };
}
