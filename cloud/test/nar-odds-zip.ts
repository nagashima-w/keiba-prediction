/** テスト用: CSV 1 本の ZIP を手で組む(Issue #919)。 */
import { crc32, deflateRawSync } from "node:zlib";

export function zipOf(name: string, text: string | Uint8Array, method: 0 | 8 = 8): Uint8Array {
  const data = typeof text === "string" ? Buffer.from(text, "utf-8") : Buffer.from(text);
  const body = method === 8 ? deflateRawSync(data) : data;
  const nameBytes = Buffer.from(name, "utf-8");
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc32(data), 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  central.writeUInt32LE(0, 42);
  const cdOffset = local.length + nameBytes.length + body.length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + nameBytes.length, 12);
  end.writeUInt32LE(cdOffset, 16);
  return new Uint8Array(Buffer.concat([local, nameBytes, body, central, nameBytes, end]));
}

export const NAR_HEADER = "競馬場,競走年月日,レース番号,賭式,番号1,番号2,番号3,オッズ,オッズ（最大）,人気";

/** 見本と同じ形(BOM・CRLF)の CSV。 */
export const narCsv = (rows: readonly string[], header: string = NAR_HEADER): string => `\uFEFF${[header, ...rows].join("\r\n")}\r\n`;
