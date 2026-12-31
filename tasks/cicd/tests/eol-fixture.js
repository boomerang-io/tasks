// A cut of endoflife.date's products/full document, in its shape.
import fs from "fs";
import path from "path";
import { tmpDir } from "./helpers.js";

export const EOL_FIXTURE = {
  schema_version: "1.2.1",
  generated_at: "2026-12-31T08:23:06+00:00",
  result: [
    {
      name: "nodejs",
      label: "Node.js",
      aliases: ["node"],
      identifiers: [{ type: "purl", id: "pkg:docker/library/node" }, { type: "cpe", id: "cpe:2.3:a:nodejs:node.js" }],
      releases: [
        { name: "26", isLts: true, ltsFrom: "2026-10-28", isEol: false, eolFrom: "2029-04-30", latest: { name: "26.15.1", date: "2026-12-17" } },
        { name: "16", isLts: true, ltsFrom: "2021-10-26", isEol: true, eolFrom: "2023-09-11", latest: { name: "16.20.2", date: "2023-08-08" } },
      ],
    },
    {
      name: "log4j",
      label: "Apache Log4j",
      identifiers: [{ type: "purl", id: "pkg:maven/org.apache.logging.log4j/log4j-core" }],
      releases: [
        { name: "2", isEol: false, eolFrom: null },
        { name: "2.12", isEol: true, eolFrom: "2021-12-14" },
        { name: "1", isEol: true, eolFrom: "2015-10-15" },
      ],
    },
    {
      name: "angular",
      label: "Angular",
      identifiers: [{ type: "purl", id: "pkg:npm/%40angular/core" }],
      releases: [{ name: "9", isEol: true, eolFrom: "2021-08-06", latest: { name: "9.1.13", date: "2020-12-16" } }],
    },
    { name: "alpine-linux", label: "Alpine Linux", identifiers: [], releases: [{ name: "3.17", isEol: true, eolFrom: "2024-11-22" }, { name: "3.24", isEol: false, eolFrom: "2028-05-01" }] },
    { name: "future", label: "Future", identifiers: [{ type: "purl", id: "pkg:npm/future" }], releases: [{ name: "1", isEol: false, eolFrom: "2027-06-01" }] },
  ],
};

export function eolDataFile() {
  const file = path.join(tmpDir(), "products.json");
  fs.writeFileSync(file, JSON.stringify(EOL_FIXTURE));
  return file;
}
