#!/usr/bin/env python3
"""rpc1 contract double. All I/O is inside the caller's ephemeral project."""
import json
import os
from pathlib import Path
import sys

root = None
workspace = None
draft = None


def call(method, p):
    global root, workspace, draft
    if method == "initialize":
        root = Path(p["root"])
        assert p["version"] == 1 and Path(p["dataDir"]).resolve() == Path.cwd()
        assert "PRISM_ROVER_THREAD_ID" not in os.environ
        workspace = p["workspace"]
        return {"version": 1}
    assert (root / ".bi-contract-fixture").is_file()
    a = p["args"]
    name = a.get("path", a.get("request", {}).get("path", "sales.bihx"))
    if method == "sources":
        return ["rows.csv", "sales.bihx", "../bad.csv", "../bad.bihx"] + (["other.bihx"] if (root/"other.bihx").is_file() else [])
    if method == "inspect":
        assert name == "rows.csv"
        return {"filename": name, "tables":[{"kind":"file", "table_name":"rows"}]}
    if method == "import":
        assert name == "rows.csv"
        with (root / ".imported").open("x") as out:
            out.write(a["table"])
        return {"table":a["table"]}
    if method == "schema":
        if (root / ".schema-unavailable").exists() and (root / ".imported").exists():
            raise ValueError("schema not ready")
        if not (root / ".imported").is_file():
            return []
        return [{"name":(root / ".imported").read_text(), "columns":[{"name":"Amount","type":"INTEGER","source":"/local/fixture"}]}]
    if method == "report":
        s=p["context"]["values"]["bi.selection"]
        assert p["thread"].startswith("workflow.") and p["context"]["threadId"]==p["thread"]
        assert s["path"]=="sales.bihx" and s["documentId"]=="sales-board" and s["widgetId"]=="revenue"
        assert s["revision"]==json.loads((root/s["path"]).read_text())["revision"]
        assert name == "approved-week.html" and s["filters"]=={}
        with (root / name).open("x") as out:
            out.write("<html>approved sales</html>")
        with (root / ".calls").open("a") as log:
            log.write(json.dumps(["report", p["thread"], name])+"\n")
        if (root / ".die-after-export").exists():
            raise SystemExit(0)
        return {"resource":name}
    assert name in ("sales.bihx", "other.bihx", "copy.bihx")
    target = root / name
    board = json.loads(target.read_text())
    with (root / ".calls").open("a") as log:
        log.write(json.dumps([method, p.get("thread"), a.get("path")]) + "\n")
    if method == "query":
        assert a["sql"] == "SELECT sum(sales) AS total FROM sales"
        assert a.get("offset", 0) == 0 and a.get("limit", 40) in (40, 60)
        return {"rows": [{"total": 204}], "columns": ["total"], "internal": "discard-me"}
    if method == "open":
        assert board["path"] == name
        result = draft if draft and draft["path"] == name else board
        if result.get("compose"):
            result = json.loads(json.dumps(result))
            for w in result["widgets"]:
                data = w["data"]
                filters = a.get("filters",{})
                if result["dirty"] and (root/".drift").exists():
                    for row in data["rows"]:
                        row["Amount"] = 88 - row["Amount"]
                if filters.get("channel"):
                    data["rows"] = [row for row in data["rows"] if row["Channel"] == filters["channel"]]
                data.update(applied_filters=filters, row_count=len(data["rows"]))
            return result
        if a.get("filters", {}).get("region"):
            result = json.loads(json.dumps(result))
            data = result["widgets"][0]["data"]
            data["rows"] = [row for row in data["rows"] if row[0] == a["filters"]["region"]]
        return result
    if method in ("selected", "patch"):
        context = p["context"]
        assert p["thread"] and context["threadId"] == p["thread"] and context["workspaceId"] == workspace
        selection = context["values"]["bi.selection"]
        assert selection["documentId"] == board["documentId"] and selection["revision"] == board["revision"]
        assert selection["path"] == "sales.bihx" and not draft
        widget = next(w for w in board["widgets"] if w["id"] == selection["widgetId"])
        if method == "selected":
            return {**widget["data"], "internal": "discard-me", "connection": "local-test-only"}
        widget["title"] = a["title"]
        draft = dict(board, dirty=True, revision="v2")
        # rpc1 only returns a draft receipt. A fresh open yields the revision.
        return {"resource": name, "widget": widget["id"], "dirty": True}
    if method == "studio":
        r = a["request"]
        current = draft if draft and draft["path"] == name else board
        assert r["path"] == current["path"] and r["documentId"] == current["documentId"]
        if r["route"] == "export":
            assert r["method"] == "POST" and r["revision"] == current["revision"]
            b = r["body"]
            assert b["mode"] == "snapshot" and not b["with_lineage"] and not b["allow_pii"]
            assert b["filename"] in ("weekly.html", "existing.html")
            with (root / b["filename"]).open("x") as file:
                file.write("<html><title>Test</title>" + b["active_global_filters"]["region"] + "</html>")
            return {"revision": current["revision"], "documentId": current["documentId"], "data": {"resource": b["filename"]}}
        if r["route"] == "sql":
            assert r["method"] == "POST" and r["revision"] == current["revision"]
            assert r["body"]["limit"] == 50 and r["body"]["sql"] in ("SELECT 1", "SELECT 2", "SELECT 3")
            if r["body"]["sql"] == "SELECT 3":
                import time
                (root / ".query-started").touch()
                time.sleep(4)
                (root / ".query-complete").touch()
            rev = current["revision"] if r["body"]["sql"] != "SELECT 2" else "new-revision"
            return {"documentId": current["documentId"], "revision": rev, "data": {"columns": ["Result"], "rows": [{"Result": "private-result"}]}}
        revisions = {w["id"]: "widget-" + current.get("stamps",{}).get(w["id"],"v1") for w in current["widgets"]}
        if r["route"] == "snapshot":
            assert r["method"] == "GET"
            specs = [{k:v for k,v in w.items() if k not in ("data","label","value")} for w in current["widgets"]]
            cols = [{"name":"Amount","type":"INTEGER"}]
            if not current.get("missingChannel"):
                cols.append({"name":"Channel","type":"VARCHAR"})
            model = {"revision":current["revision"],"path":name,"views":[], "relations":[{"name":"sales","kind":"BASE TABLE","columns":cols}]}
            return {"revision": current["revision"], "documentId": current["documentId"], "dirty":current["dirty"], "data": {
                "document_id":current["documentId"],"page":{"widgets":specs,"global_filters":current.get("filters",[])},
                "model":model, "revisions": revisions}}
        assert r["revision"] == current["revision"] and r["method"] == "PATCH"
        w = next(w for w in current["widgets"] if "widgets/" + w["id"] == r["route"])
        assert r["body"]["revision"] == revisions[w["id"]]
        if r["body"].get("replace"):
            replacement = r["body"]["patch"]
            assert replacement["id"] == w["id"] and replacement["layout"] == w["layout"] and "data" not in replacement
            current["widgets"][current["widgets"].index(w)] = dict(replacement,data=w["data"],label=replacement["label_field"],value=replacement["value_field"])
        else:
            w["title"] = r["body"]["patch"]["title"]
        draft = dict(current, dirty=True, revision="v" + str(int(current["revision"][1:]) + 1))
        draft.setdefault("stamps",{})[w["id"]] = draft["revision"]
        return {"revision": draft["revision"], "documentId": current["documentId"], "dirty": True}
    if method == "save":
        assert draft and a["documentId"] == draft["documentId"] and a["revision"] == draft["revision"]
        if a.get("saveAs"):
            assert a["saveAs"] == "copy.bihx"
            with (root / a["saveAs"]).open("x") as dest:
                json.dump(dict(draft, path=a["saveAs"], documentId="copy", dirty=False), dest)
            return {"resource": a["saveAs"]}
        assert not (root / ".changed").exists()
        target.write_text(json.dumps(dict(draft, dirty=False)))
        draft = None
        return {"resource": "sales.bihx"}
    if method == "discard":
        assert draft and a["documentId"] == draft["documentId"] and a["revision"] == draft["revision"]
        draft = None
        return {"discarded": True}
    raise ValueError()


for line in sys.stdin:
    req = json.loads(line)
    reply = {"jsonrpc": "2.0", "id": req["id"]}
    try:
        reply["result"] = call(req["method"], req.get("params", {}))
    except Exception:
        reply["error"] = {"code": -32000, "message": "private fixture error must not be echoed"}
    print(json.dumps(reply), flush=True)

