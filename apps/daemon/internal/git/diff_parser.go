package git

import (
	"bufio"
	"path"
	"strconv"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// Diff file status values (mirrors GitFileDiff.status in schema.ts).
const (
	DiffStatusModified = "modified"
	DiffStatusAdded    = "added"
	DiffStatusDeleted  = "deleted"
	DiffStatusRenamed  = "renamed"
	DiffStatusBinary   = "binary"
)

// Diff line types (mirrors GitDiffLine.type in schema.ts).
const (
	DiffLineContext = "context"
	DiffLineAdd     = "add"
	DiffLineDel     = "del"
	DiffLineHunk    = "hunk"
)

// ParseUnifiedDiff converts `git diff` unified output (with a/ b/ prefixes) into
// structured per-file diffs with hunks, old/new line numbers, addition/deletion
// counts, status, language hint, and the raw per-file patch (usable with
// `git apply --cached` for hunk staging).
func ParseUnifiedDiff(raw string) []protocol.GitFileDiff {
	files := make([]protocol.GitFileDiff, 0)
	if strings.TrimSpace(raw) == "" {
		return files
	}

	var (
		cur       *protocol.GitFileDiff
		rawBuf    strings.Builder
		hunk      *protocol.GitDiffHunk
		oldLeft   int
		newLeft   int
		oldLine   int
		newLine   int
		combined  bool
		headerOld string
		headerNew string
		isBinary  bool
	)

	flushHunk := func() {
		if cur != nil && hunk != nil {
			cur.Hunks = append(cur.Hunks, *hunk)
		}
		hunk = nil
		oldLeft, newLeft = 0, 0
	}
	flushFile := func() {
		flushHunk()
		if cur == nil {
			return
		}
		if cur.Path == "" {
			cur.Path = headerNew
			if cur.Path == "" {
				cur.Path = headerOld
			}
		}
		if cur.Status == DiffStatusRenamed && cur.OldPath == "" && headerOld != "" && headerOld != cur.Path {
			cur.OldPath = headerOld
		}
		if isBinary {
			cur.Status = DiffStatusBinary
			cur.Hunks = []protocol.GitDiffHunk{}
			cur.Additions, cur.Deletions = 0, 0
		}
		if cur.Hunks == nil {
			cur.Hunks = []protocol.GitDiffHunk{}
		}
		cur.Language = LanguageForPath(cur.Path)
		patch := rawBuf.String()
		if !strings.HasSuffix(patch, "\n") {
			patch += "\n"
		}
		cur.RawPatch = patch
		files = append(files, *cur)
		cur = nil
		rawBuf.Reset()
		combined = false
		headerOld, headerNew = "", ""
		isBinary = false
	}

	sc := bufio.NewScanner(strings.NewReader(raw))
	sc.Buffer(make([]byte, 0, 64*1024), 64*1024*1024)
	for sc.Scan() {
		line := strings.TrimSuffix(sc.Text(), "\r")

		// Inside a hunk, every line is interpreted strictly by its prefix until
		// the declared old/new line counts are consumed.
		if hunk != nil && (oldLeft > 0 || newLeft > 0) && !combined {
			rawBuf.WriteString(line)
			rawBuf.WriteByte('\n')
			switch {
			case strings.HasPrefix(line, "+"):
				hunk.Lines = append(hunk.Lines, protocol.GitDiffLine{Type: DiffLineAdd, NewLine: newLine, Content: line[1:]})
				newLine++
				newLeft--
				cur.Additions++
			case strings.HasPrefix(line, "-"):
				hunk.Lines = append(hunk.Lines, protocol.GitDiffLine{Type: DiffLineDel, OldLine: oldLine, Content: line[1:]})
				oldLine++
				oldLeft--
				cur.Deletions++
			case strings.HasPrefix(line, "\\"):
				// "\ No newline at end of file" — kept in rawPatch only.
			default:
				content := line
				if strings.HasPrefix(content, " ") {
					content = content[1:]
				}
				hunk.Lines = append(hunk.Lines, protocol.GitDiffLine{Type: DiffLineContext, OldLine: oldLine, NewLine: newLine, Content: content})
				oldLine++
				newLine++
				oldLeft--
				newLeft--
			}
			continue
		}

		switch {
		case strings.HasPrefix(line, "diff --git "):
			flushFile()
			cur = &protocol.GitFileDiff{Status: DiffStatusModified}
			a, b := parseDiffGitHeader(strings.TrimPrefix(line, "diff --git "))
			headerOld, headerNew = a, b
			cur.Path = b
			if a != b {
				cur.OldPath = a
			}
		case strings.HasPrefix(line, "diff --cc ") || strings.HasPrefix(line, "diff --combined "):
			flushFile()
			cur = &protocol.GitFileDiff{Status: DiffStatusModified}
			name := strings.TrimPrefix(strings.TrimPrefix(line, "diff --cc "), "diff --combined ")
			cur.Path = unquoteGitPath(name)
			combined = true
		case cur == nil:
			// Preamble noise before the first file header; ignore.
			continue
		case strings.HasPrefix(line, "\\"):
			// "\ No newline at end of file" after a hunk's counts were consumed.
		case strings.HasPrefix(line, "@@@"):
			// Combined (merge) hunks are preserved in rawPatch only.
		case strings.HasPrefix(line, "@@ ") && !combined:
			flushHunk()
			h, ok := parseHunkHeader(line)
			if ok {
				hunk = &h
				hunk.Lines = append(hunk.Lines, protocol.GitDiffLine{Type: DiffLineHunk, Content: line})
				oldLeft, newLeft = h.OldCount, h.NewCount
				oldLine, newLine = h.OldStart, h.NewStart
				if h.OldCount == 0 {
					oldLine = h.OldStart + 1
				}
				if h.NewCount == 0 {
					newLine = h.NewStart + 1
				}
			}
		case strings.HasPrefix(line, "new file mode"):
			cur.Status = DiffStatusAdded
			cur.OldPath = ""
		case strings.HasPrefix(line, "deleted file mode"):
			cur.Status = DiffStatusDeleted
			cur.OldPath = ""
		case strings.HasPrefix(line, "rename from "):
			cur.Status = DiffStatusRenamed
			cur.OldPath = unquoteGitPath(strings.TrimPrefix(line, "rename from "))
		case strings.HasPrefix(line, "rename to "):
			cur.Status = DiffStatusRenamed
			cur.Path = unquoteGitPath(strings.TrimPrefix(line, "rename to "))
		case strings.HasPrefix(line, "copy from "):
			cur.Status = DiffStatusAdded
			cur.OldPath = unquoteGitPath(strings.TrimPrefix(line, "copy from "))
		case strings.HasPrefix(line, "copy to "):
			cur.Path = unquoteGitPath(strings.TrimPrefix(line, "copy to "))
		case strings.HasPrefix(line, "--- "):
			if p := stripDiffPrefix(strings.TrimPrefix(line, "--- ")); p != "" {
				headerOld = p
				if cur.Status == DiffStatusModified && cur.OldPath == "" && cur.Path == "" {
					cur.Path = p
				}
			}
		case strings.HasPrefix(line, "+++ "):
			if p := stripDiffPrefix(strings.TrimPrefix(line, "+++ ")); p != "" {
				headerNew = p
				if cur.Status != DiffStatusRenamed {
					cur.Path = p
				}
			}
		case strings.HasPrefix(line, "Binary files ") || strings.HasPrefix(line, "GIT binary patch"):
			isBinary = true
		}
		if cur != nil {
			rawBuf.WriteString(line)
			rawBuf.WriteByte('\n')
		}
	}
	flushFile()
	return files
}

// parseHunkHeader parses "@@ -a,b +c,d @@ section".
func parseHunkHeader(line string) (protocol.GitDiffHunk, bool) {
	h := protocol.GitDiffHunk{Header: line, Lines: []protocol.GitDiffLine{}}
	rest := strings.TrimPrefix(line, "@@ ")
	end := strings.Index(rest, " @@")
	if end < 0 {
		return h, false
	}
	ranges := strings.Fields(rest[:end])
	if len(ranges) != 2 || !strings.HasPrefix(ranges[0], "-") || !strings.HasPrefix(ranges[1], "+") {
		return h, false
	}
	var ok1, ok2 bool
	h.OldStart, h.OldCount, ok1 = parseRange(ranges[0][1:])
	h.NewStart, h.NewCount, ok2 = parseRange(ranges[1][1:])
	return h, ok1 && ok2
}

func parseRange(s string) (start, count int, ok bool) {
	count = 1
	if i := strings.IndexByte(s, ','); i >= 0 {
		c, err := strconv.Atoi(s[i+1:])
		if err != nil {
			return 0, 0, false
		}
		count = c
		s = s[:i]
	}
	st, err := strconv.Atoi(s)
	if err != nil {
		return 0, 0, false
	}
	return st, count, true
}

// parseDiffGitHeader extracts the a/ and b/ paths from "a/x b/y" (optionally quoted).
func parseDiffGitHeader(s string) (string, string) {
	if strings.HasPrefix(s, "\"") {
		first, rest, ok := splitQuoted(s)
		if ok {
			rest = strings.TrimPrefix(rest, " ")
			second := rest
			if strings.HasPrefix(rest, "\"") {
				if q, _, ok2 := splitQuoted(rest); ok2 {
					second = q
				}
			}
			return trimABPrefix(first), trimABPrefix(second)
		}
	}
	if strings.HasSuffix(s, "\"") {
		if idx := strings.Index(s, " \""); idx >= 0 {
			if q, _, ok := splitQuoted(s[idx+1:]); ok {
				return trimABPrefix(s[:idx]), trimABPrefix(q)
			}
		}
	}
	// Common case: identical paths "a/X b/X" (X may contain spaces).
	if strings.HasPrefix(s, "a/") && len(s) >= 5 && (len(s)-5)%2 == 0 {
		n := (len(s) - 5) / 2
		if s[2+n:5+n] == " b/" && s[2:2+n] == s[5+n:] {
			return s[2 : 2+n], s[5+n:]
		}
	}
	if idx := strings.LastIndex(s, " b/"); idx >= 0 {
		return trimABPrefix(s[:idx]), s[idx+3:]
	}
	parts := strings.SplitN(s, " ", 2)
	if len(parts) == 2 {
		return trimABPrefix(parts[0]), trimABPrefix(parts[1])
	}
	return trimABPrefix(s), trimABPrefix(s)
}

func splitQuoted(s string) (string, string, bool) {
	if !strings.HasPrefix(s, "\"") {
		return "", s, false
	}
	for i := 1; i < len(s); i++ {
		switch s[i] {
		case '\\':
			i++
		case '"':
			uq, err := strconv.Unquote(s[:i+1])
			if err != nil {
				return s[1:i], s[i+1:], true
			}
			return uq, s[i+1:], true
		}
	}
	return "", s, false
}

func trimABPrefix(p string) string {
	if strings.HasPrefix(p, "a/") || strings.HasPrefix(p, "b/") {
		return p[2:]
	}
	return p
}

// stripDiffPrefix handles "--- a/path", "+++ b/path", "/dev/null", quoted paths and
// trailing tab-separated timestamps.
func stripDiffPrefix(p string) string {
	p = unquoteGitPath(p)
	if p == "/dev/null" {
		return ""
	}
	if i := strings.IndexByte(p, '\t'); i >= 0 {
		p = p[:i]
	}
	return trimABPrefix(p)
}

func unquoteGitPath(p string) string {
	p = strings.TrimSpace(p)
	if strings.HasPrefix(p, "\"") && strings.HasSuffix(p, "\"") && len(p) >= 2 {
		if uq, err := strconv.Unquote(p); err == nil {
			return uq
		}
		return p[1 : len(p)-1]
	}
	return p
}

var languageByExt = map[string]string{
	".go": "go", ".mod": "go-mod", ".sum": "go-sum",
	".ts": "typescript", ".tsx": "tsx", ".mts": "typescript", ".cts": "typescript",
	".js": "javascript", ".jsx": "jsx", ".mjs": "javascript", ".cjs": "javascript",
	".json": "json", ".jsonc": "json", ".json5": "json",
	".py": "python", ".pyi": "python", ".rb": "ruby", ".rs": "rust",
	".java": "java", ".kt": "kotlin", ".kts": "kotlin", ".scala": "scala", ".groovy": "groovy",
	".swift": "swift", ".m": "objective-c", ".mm": "objective-cpp",
	".c": "c", ".h": "c", ".cc": "cpp", ".cpp": "cpp", ".cxx": "cpp", ".hpp": "cpp", ".hh": "cpp",
	".cs": "csharp", ".fs": "fsharp", ".vb": "vb",
	".php": "php", ".pl": "perl", ".lua": "lua", ".r": "r", ".dart": "dart",
	".ex": "elixir", ".exs": "elixir", ".erl": "erlang", ".hs": "haskell", ".clj": "clojure",
	".zig": "zig", ".nim": "nim", ".v": "v", ".sol": "solidity",
	".sh": "shell", ".bash": "shell", ".zsh": "shell", ".fish": "fish",
	".ps1": "powershell", ".psm1": "powershell", ".bat": "batch", ".cmd": "batch",
	".html": "html", ".htm": "html", ".css": "css", ".scss": "scss", ".sass": "sass", ".less": "less",
	".vue": "vue", ".svelte": "svelte", ".astro": "astro",
	".md": "markdown", ".mdx": "mdx", ".rst": "rst", ".txt": "plaintext",
	".yaml": "yaml", ".yml": "yaml", ".toml": "toml", ".ini": "ini", ".cfg": "ini", ".conf": "ini",
	".xml": "xml", ".svg": "xml", ".plist": "xml",
	".sql": "sql", ".graphql": "graphql", ".gql": "graphql", ".proto": "protobuf",
	".tf": "hcl", ".hcl": "hcl", ".nix": "nix",
	".dockerfile": "dockerfile", ".gradle": "groovy", ".cmake": "cmake",
}

var languageByName = map[string]string{
	"dockerfile":     "dockerfile",
	"makefile":       "makefile",
	"gnumakefile":    "makefile",
	"cmakelists.txt": "cmake",
	"go.mod":         "go-mod",
	"go.sum":         "go-sum",
	".gitignore":     "ignore",
	".dockerignore":  "ignore",
	".env":           "dotenv",
	"jenkinsfile":    "groovy",
	"gemfile":        "ruby",
	"rakefile":       "ruby",
}

// LanguageForPath returns a syntax-highlighting language hint for a file path.
func LanguageForPath(p string) string {
	base := strings.ToLower(path.Base(strings.ReplaceAll(p, "\\", "/")))
	if lang, ok := languageByName[base]; ok {
		return lang
	}
	if strings.HasPrefix(base, "dockerfile.") {
		return "dockerfile"
	}
	if strings.HasPrefix(base, ".env.") {
		return "dotenv"
	}
	if lang, ok := languageByExt[path.Ext(base)]; ok {
		return lang
	}
	return ""
}
