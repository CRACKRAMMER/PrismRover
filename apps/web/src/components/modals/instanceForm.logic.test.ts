import { it, expect } from "vitest";
import { homeKey, instanceVariables } from "./instanceForm.logic";

it("retains exact values, including equals and spaces, in the instance environment",()=>{
  expect(instanceVariables([{key:" Flag ",value:" x=y "},{key:"BLANK",value:""}])).toEqual({Flag:" x=y ",BLANK:""});
  expect(instanceVariables([{key:"",value:""}])).toEqual({});
  expect(homeKey("pi")).toBe("PI_CODING_AGENT_DIR");
});

it("rejects hidden loss through case folding or missing and special names",()=>{
  for (const key of ["", " ", "1A", "bad key", "__proto__", "constructor", "name", "NAME"]) {
    expect(instanceVariables([{key:"Name",value:"one"},{key,value:"two"}])).toBeNull();
  }
});
