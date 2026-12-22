import type { ConverterShape } from "../converter/index.js";

export const binaryFormats: readonly { mime: string; aliases?: readonly string[]; extension: string; shape: ConverterShape; code: number }[] = [
  { mime: "application/pdf", extension: "pdf", shape: "document", code: 1 },
  { mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", extension: "docx", shape: "document", code: 2 },
  { mime: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extension: "pptx", shape: "document", code: 3 },
  { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extension: "xlsx", shape: "book", code: 4 },
  { mime: "application/vnd.ms-excel", aliases: ["application/x-msexcel"], extension: "xls", shape: "book", code: 5 },
  { mime: "application/vnd.oasis.opendocument.text", extension: "odt", shape: "document", code: 6 },
  { mime: "application/vnd.oasis.opendocument.spreadsheet", extension: "ods", shape: "book", code: 7 },
  { mime: "application/vnd.oasis.opendocument.presentation", extension: "odp", shape: "document", code: 8 },
];

// Existing extension and whole-name matches, excluding the JSON/HTML compatibility path.
export const textExtensions = new Set(`css scss sass less styl js jsx ts tsx vue svelte astro py rb php java cs go rs swift kt scala c cpp cc cxx h hpp m mm d jl ex exs erl hrl clj cljs groovy dart hs lhs ml mli fs fsx nim cr zig lua pl pm r vb bas sh bash zsh ps1 psm1 psd1 bat cmd coffee yaml yml toml xml ini cfg conf properties env plist md markdown rst adoc asciidoc tex txt tf tfvars hcl dockerfile jenkinsfile sql pug hbs twig njk liquid erb mustache handlebars slim haml graphql gql proto gradle rake gyp make mak cmake diff patch gitignore gitattributes eslintrc babelrc dockerignore editorconfig scm lisp rkt cson cls lock pp kts f f90 elm fsi jbuilder csv`.split(" "));
export const textBasenames = new Set(["Makefile", "Dockerfile", "Jenkinsfile"]);
export const applicationText = new Set(["xml", "javascript", "x-javascript", "typescript", "x-yaml", "yaml", "toml", "graphql"]);
export const csvMediaTypes = new Set(["text/csv", "application/csv"]);
