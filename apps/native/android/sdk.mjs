// Keep clean Tauri Android initializations reproducible. The CLI's template
// may target a newer platform than both the plugins and the release runner.
export const compileSdk = 36;
export const buildTools = "36.1.0";

export function configureSdk(input) {
  const lineEnding = input.includes("\r\n") ? "\r\n" : "\n";
  const settings = input.replaceAll("\r\n", "\n").split("\n");
  for (const key of ["compileSdk", "targetSdk", "buildToolsVersion"]) {
    const assignment = new RegExp("^([ \\t]*)" + key + "[ \\t]*=");
    const matches = settings.filter((line) => assignment.test(line));
    if (
      matches.length !== 1 &&
      !(key === "buildToolsVersion" && !matches.length)
    )
      throw Error("Unrecognized Android template for " + key);
    if (!matches.length) {
      const anchor = settings.findIndex((line) =>
        /^\s*compileSdk\s*=/.test(line),
      );
      const indent = settings[anchor].match(/^\s*/)[0];
      settings.splice(
        anchor + 1,
        0,
        indent + 'buildToolsVersion = "' + buildTools + '"',
      );
      continue;
    }
    const previous = matches[0];
    const normalized = previous.trim();
    if (
      !/^(?:compileSdk|targetSdk)\s*=\s*\d+$/.test(normalized) &&
      !/^buildToolsVersion\s*=\s*"\d+\.\d+\.\d+"$/.test(normalized)
    ) {
      throw Error("Unexpected Android SDK expression for " + key);
    }
    const value =
      key === "buildToolsVersion"
        ? JSON.stringify(buildTools)
        : String(compileSdk);
    settings[settings.indexOf(previous)] =
      previous.match(assignment)[1] + key + " = " + value;
  }
  return settings.join(lineEnding);
}

// Plugins have separate Android Gradle Plugin defaults even when the app
// explicitly specifies buildToolsVersion. Configure them from our root script
// so no generated plugin or Cargo registry sources need patching.
export function configureLibraries(input) {
  const eol = input.includes("\r\n") ? "\r\n" : "\n";
  const start = "// PrismRover Android tools";
  const end = "// End PrismRover Android tools";
  const block = [
    start,
    "subprojects {",
    '    pluginManager.withPlugin("com.android.library") {',
    "        extensions.configure<com.android.build.api.variant.LibraryAndroidComponentsExtension> {",
    '            finalizeDsl { it.buildToolsVersion = "' + buildTools + '" }',
    "        }",
    "    }",
    "}",
    end,
  ].join(eol);
  const i = input.indexOf(start);
  const j = input.indexOf(end);
  if (i === -1 && j === -1) return input.trimEnd() + eol + eol + block + eol;
  if (
    i < 0 ||
    j <= i ||
    input.lastIndexOf(start) !== i ||
    input.lastIndexOf(end) !== j
  )
    throw Error("Unexpected Android tools configuration");
  return input.slice(0, i) + block + input.slice(j + end.length);
}

// Generated Tauri manifests must not opt user drafts, device identities or
// pairings into cloud backup or device-to-device migration.
export function configureBackup(input) {
  const tags=input.match(/<application\b[^>]*>/g);
  if (tags?.length!==1) throw Error("Unrecognized Android application manifest");
  const clean=tags[0].replace(/\s+android:(allowBackup|fullBackupContent|dataExtractionRules)\s*=\s*(?:"[^"]*"|'[^']*')/g,"");
  return input.replace(tags[0],clean.replace("<application",'<application android:allowBackup="false" android:fullBackupContent="false" android:dataExtractionRules="@xml/rover_data_extraction"'));
}

const domains=["root","file","database","sharedpref","device_root","device_file","device_database","device_sharedpref","external"];
const excludes=domains.map(domain=>'    <exclude domain="'+domain+'" path="." />').join("\n");
export const backupRules=[
  '<?xml version="1.0" encoding="utf-8"?>',
  '<data-extraction-rules>',
  '  <cloud-backup>',excludes,'  </cloud-backup>',
  '  <device-transfer>',excludes,'  </device-transfer>',
  '</data-extraction-rules>',''
].join("\n");
