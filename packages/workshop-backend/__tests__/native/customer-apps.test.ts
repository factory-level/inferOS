import { describe, expect, it } from "vitest";
import { customerAppsFrom } from "../../src/customer-apps.js";

const apps = { name: "FieldOps", pod: {
  inferlab: "https://fieldops.example.test", inferos: "https://os.fieldops.example.test",
  work: "https://work.fieldops.example.test", crm: "https://crm.fieldops.example.test",
} };

describe("customer app navigation", () => {
  it("keeps each customer's explicit destinations", () => {
    expect(customerAppsFrom(JSON.stringify(apps))).toEqual(apps);
    const second = { name: "Second customer", pod: { inferlab: "https://second.test", inferos: "https://os.second.test" } };
    expect(customerAppsFrom(JSON.stringify(second))).toEqual(second);
  });
  it("refuses unsafe URLs in every app and malformed configuration", () => {
    for (const key of Object.keys(apps.pod)) {
      for (const url of ["javascript:alert(1)", "https://user:secret@host.test", "http://remote.test", "//host.test",
        "http://localhost.remote.test", "http://work.localhost.remote.test"]) {
        expect(customerAppsFrom(JSON.stringify({ ...apps, pod: { ...apps.pod, [key]: url } }))).toBeUndefined();
      }
    }
    for (const value of [undefined, "bad json", "null", "{}", JSON.stringify({ ...apps, pod: { work: apps.pod.work } })])
      expect(customerAppsFrom(value)).toBeUndefined();
  });
  it("supports local ports and ignores unknown config fields", () => {
    const local = { name: "Local", pod: { inferlab: "http://localhost:3000", inferos: "http://localhost:8787" } };
    expect(customerAppsFrom(JSON.stringify({ ...local, secret: "do-not-expose" }))).toEqual(local);
  });
  it("supports a local Work Space host, which is loopback too (FAC-487)", () => {
    const local = { name: "Local", pod: { inferlab: "http://localhost:3700", inferos: "http://localhost:9487",
      work: "http://00000000-0000-4000-8000-00000000c100.work.localhost:3730" } };
    expect(customerAppsFrom(JSON.stringify(local))).toEqual(local);
  });
});
