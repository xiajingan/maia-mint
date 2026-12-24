import { Ajv } from "ajv";
import addFormats from "ajv-formats";
export function createTaskValidator() {
  const ajv = new Ajv();
  addFormats.default(ajv);
  ajv.addFormat(
    "snowflake",
    (value) =>
      /^[1-9][0-9]{0,18}(?![\s\S])/.test(value) &&
      BigInt(value) <= 9223372036854775807n,
  );
  return ajv;
}
