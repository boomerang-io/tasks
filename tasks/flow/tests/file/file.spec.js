import { expect } from "chai";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const runnerPath = fileURLToPath(new URL("../helpers/run-command.js", import.meta.url));

// Runs one commands/file.js export in its own process, the way the dispatcher does.
function runCommand(command, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [runnerPath, "file", command], {
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// Turns { name: value } task params into the PARAM_NAMES / PARAM_<NAME> env vars task-core resolves
// them from, using the same normalisation as packages/core/src/params.js's envName().
function paramEnv(values) {
  const env = { PARAM_NAMES: Object.keys(values).join(",") };
  for (const [name, value] of Object.entries(values)) {
    env["PARAM_" + name.toUpperCase().replace(/[^A-Za-z0-9_]/g, "_")] = value;
  }
  return env;
}

describe("file commands", () => {
  let tmpDir;
  let filePath;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "task-flow-file-"));
    filePath = path.join(tmpDir, "testfile.txt");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  describe("createFile", () => {
    it("writes the content to the path", async () => {
      const result = await runCommand(
        "createFile",
        paramEnv({ path: filePath, content: "pandas are adorable" })
      );

      expect(result.code, result.stderr).to.equal(0);
      expect(await fs.readFile(filePath, "utf-8")).to.equal("pandas are adorable");
    });

    it("creates missing parent directories when createDir is set", async () => {
      const nestedPath = path.join(tmpDir, "a", "b", "testfile.txt");
      const result = await runCommand(
        "createFile",
        paramEnv({ path: nestedPath, content: "pandas are adorable", createDir: "true" })
      );

      expect(result.code, result.stderr).to.equal(0);
      expect(await fs.readFile(nestedPath, "utf-8")).to.equal("pandas are adorable");
    });
  });

  describe("checkFileContainsString", () => {
    it("succeeds when the expression is found", async () => {
      await fs.writeFile(filePath, "pandas are adorable");
      const result = await runCommand(
        "checkFileContainsString",
        paramEnv({ path: filePath, expression: "pandas", failIfNotFound: "true" })
      );

      expect(result.code, result.stderr).to.equal(0);
    });

    it("fails when the expression is missing and failIfNotFound is set", async () => {
      await fs.writeFile(filePath, "pandas are adorable");
      const result = await runCommand(
        "checkFileContainsString",
        paramEnv({ path: filePath, expression: "koalas", failIfNotFound: "true" })
      );

      expect(result.code).to.equal(1);
    });
  });

  describe("replaceTokensInFile", () => {
    it("replaces each token with the value of the property of that name", async () => {
      await fs.writeFile(filePath, "hello @name@, welcome to @place@");
      const allParams = Buffer.from("name=there\nplace=here\n").toString("base64");

      const { code, stdout, stderr } = await runCommand("replaceTokensInFile", paramEnv({ path: tmpDir, files: "testfile.txt", allParams }));

      expect(code, stdout + stderr).to.equal(0);
      expect(await fs.readFile(filePath, "utf-8")).to.equal("hello there, welcome to here");
    });

    // A blank param reaches the task either as an empty value or not at all, depending on whether
    // its name is listed: both mean "no properties", and the replace is still attempted.
    for (const [how, extra] of [["left out", {}], ["empty", { allParams: "" }]]) {
      it(`attempts the replace when allParams is ${how}, and succeeds with nothing to substitute`, async () => {
        await fs.writeFile(filePath, "hello @name@");

        const { code, stdout, stderr } = await runCommand("replaceTokensInFile", paramEnv({ path: tmpDir, files: "testfile.txt", ...extra }));

        expect(code, stdout + stderr).to.equal(0);
        expect(await fs.readFile(filePath, "utf-8")).to.equal("hello @name@");
      });

      it(`lets the replace decide the outcome when allParams is ${how}: no matching file fails only with failIfNotFound`, async () => {
        await fs.writeFile(filePath, "hello @name@");

        const lenient = await runCommand("replaceTokensInFile", paramEnv({ path: tmpDir, files: "nothing-by-this-name.txt", ...extra }));
        expect(lenient.code, lenient.stdout + lenient.stderr).to.equal(0);

        const strict = await runCommand("replaceTokensInFile", paramEnv({ path: tmpDir, files: "nothing-by-this-name.txt", failIfNotFound: "true", ...extra }));
        expect(strict.code).to.equal(1);
        expect(strict.stdout + strict.stderr).to.include("Not found any matches");
      });
    }
  });

  describe("replaceStringInFile", () => {
    it("replaces the matched string in place", async () => {
      await fs.writeFile(filePath, "pandas are adorable");
      const result = await runCommand(
        "replaceStringInFile",
        paramEnv({ path: filePath, expression: "pandas", replaceString: "dogs" })
      );

      expect(result.code, result.stderr).to.equal(0);
      expect(await fs.readFile(filePath, "utf-8")).to.equal("dogs are adorable");
    });
  });
});
