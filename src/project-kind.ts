// What a folder with no package.json is, when it is an app in another language. Connect reads JavaScript
// packages, so for these the useful answer is which Patchstack option fits, not where to run setup.

import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';

export interface OtherProject {
  /** `WordPress`, or the language as a person would name it. */
  name: string;
  /** The file or folder it was recognised by. */
  marker: string;
  /** Folders directly inside it that hold a package.json, where such an app keeps its JavaScript part. */
  javaScriptFolders: string[];
}

/** First match wins: a WordPress site is also a PHP project, so it comes before PHP. */
const MARKERS: ReadonlyArray<readonly [name: string, markers: readonly string[]]> = [
  ['WordPress', ['wp-config.php', 'wp-config-sample.php', 'wp-load.php', 'wp-content']],
  ['PHP', ['composer.json', 'index.php']],
  ['Python', ['requirements.txt', 'pyproject.toml', 'Pipfile', 'setup.py', 'manage.py']],
  ['Ruby', ['Gemfile']],
  ['Go', ['go.mod']],
  ['Rust', ['Cargo.toml']],
  ['Java', ['pom.xml', 'build.gradle', 'build.gradle.kts']],
];

/**
 * The non-JavaScript project in this folder, or null. A package.json makes it a project Connect can set
 * up, whatever else is there: Laravel and Rails apps often have one for their front end.
 */
export function detectOtherProject(cwd: string): OtherProject | null {
  if (existsSync(path.join(cwd, 'package.json'))) return null;
  for (const [name, markers] of MARKERS) {
    const marker = markers.find((file) => existsSync(path.join(cwd, file)));
    if (marker !== undefined) return { name, marker, javaScriptFolders: javaScriptFolders(cwd) };
  }
  return null;
}

function javaScriptFolders(cwd: string): string[] {
  try {
    return readdirSync(cwd, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules' && entry.name !== 'vendor')
      .map((entry) => entry.name)
      .filter((name) => existsSync(path.join(cwd, name, 'package.json')))
      .sort();
  } catch {
    return [];
  }
}

/** What `setup` and `guide` say in a folder that holds a non-JavaScript project. */
export function otherProjectLines(project: OtherProject): string[] {
  if (project.name === 'WordPress') {
    return [
      `This is a WordPress site (found ${project.marker}). Patchstack Connect checks JavaScript packages, so it is not the right tool here.`,
      'For WordPress, use the Patchstack plugin: https://wordpress.org/plugins/patchstack/',
    ];
  }
  const folders = project.javaScriptFolders;
  return [
    `This is a ${project.name} project (found ${project.marker}). Patchstack Connect checks JavaScript packages, and this folder has no package.json.`,
    ...(folders.length > 0 ? [`There is a package.json in ${folders.map((name) => `${name}/`).join(', ')}. To check those packages, run setup in that folder.`] : []),
    'The Patchstack widget can still go on its pages: create an "Application" site in the Patchstack dashboard and add the widget snippet it gives you to the shared page template, just before </body>.',
    `The widget does not check ${project.name} packages or block attacks.`,
  ];
}
