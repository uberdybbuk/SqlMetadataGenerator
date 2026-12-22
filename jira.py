import argparse
import base64
import gzip
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from datetime import datetime, timedelta, timezone
from pathlib import Path


PAGE_SIZE = 500
KEY_BATCH_SIZE = 100
ACTIVE_CLOSED_DAYS = 14
EXCEL_TIMEOUT_SECONDS = 300
SCRIPTS_DIR = Path(__file__).resolve().parent / "scripts"
EXCEL_WRITE_PS1 = SCRIPTS_DIR / "excel_write.ps1"


# Logical field definitions matching JiraIssue.cs: (logical_name, sub_field, kind)
PROJECT_FIELDS = [
    ("parent", "key", "text"),
    ("issuetype", "name", "text"),
    ("summary", None, "text"),
    ("assignee", "displayName", "text"),
    ("reporter", "displayName", "text"),
    ("status", "name", "text"),
    ("resolution", "name", "text"),
    ("created", None, "datetime"),
    ("updated", None, "datetime"),
    ("resolutiondate", None, "datetime"),
    ("team", "name", "text"),
    ("company", "value", "text"),
    ("level3Team", None, "text"),
    ("initiative", None, "text"),
    ("program", None, "text"),
    ("group", None, "text"),
    ("groupManager", None, "text"),
    ("sponsor", None, "text"),
    ("bankProjectManagementDepartment", "value", "text"),
    ("estimation", None, "number"),
    ("salesForceBudget", None, "number"),
    ("salesForceStatus", "value", "text"),
    ("actualScopeStart", None, "date"),
    ("actualScopeEnd", None, "date"),
    ("actualPlannedStart", None, "date"),
    ("actualAnalysisStart", None, "date"),
    ("actualAnalysisEnd", None, "date"),
    ("developmentStart", None, "date"),
    ("actualDevelopmentStart", None, "date"),
    ("actualDevelopmentEnd", None, "date"),
    ("uatStart", None, "date"),
    ("uatEnd", None, "date"),
    ("actualUatStart", None, "date"),
    ("actualUatEnd", None, "date"),
    ("actualPreProdStart", None, "date"),
    ("actualPreProdEnd", None, "date"),
    ("actualSecurityApprovalEnd", None, "date"),
    ("actualProdDate", None, "date"),
    ("prodDate", None, "date"),
]

SCOPING_STANDARD_FIELDS = [
    "key",
    "parent",
    "issuetype",
    "summary",
    "assignee",
    "status",
    "resolution",
    "created",
    "updated",
    "resolutiondate",
]

MILESTONE_DATES = [
    ("Actual Scope Start", "actualScopeStart"),
    ("Actual Scope End", "actualScopeEnd"),
    ("Actual Planned Start", "actualPlannedStart"),
    ("Actual Analysis Start", "actualAnalysisStart"),
    ("Actual Analysis End", "actualAnalysisEnd"),
    ("Dev Start", "developmentStart"),
    ("Actual Dev Start", "actualDevelopmentStart"),
    ("Actual Dev End", "actualDevelopmentEnd"),
    ("UAT Start", "uatStart"),
    ("UAT End", "uatEnd"),
    ("Actual UAT Start", "actualUatStart"),
    ("Actual UAT End", "actualUatEnd"),
    ("Actual Pre-Prod Start", "actualPreProdStart"),
    ("Actual Pre-Prod End", "actualPreProdEnd"),
    ("Actual Security Approval End", "actualSecurityApprovalEnd"),
    ("Actual Prod Date", "actualProdDate"),
    ("Prod Date", "prodDate"),
]

# Request columns matching RequestExporter.cs: (header, logical_field, kind)
REQUEST_COLUMNS = [
    ("T", "issuetype", "text"),
    ("Key", "key", "key"),
    ("Summary", "summary", "text"),
    ("Assignee", "assignee", "text"),
    ("P", "priority", "text"),
    ("Status", "status", "text"),
    ("Resolution", "resolution", "text"),
    ("Project", "project", "text"),
    ("Created", "created", "datetime"),
    ("Team", "team", "text"),
    ("T-Shirt Size", "tShirtSize", "text"),
    ("Category", "category", "text"),
    ("Level-3 Team", "level3Team", "text"),
    ("Company", "company", "text"),
    ("Access Group", "accessGroup", "text"),
    ("Salesforce Budget", "salesForceBudget", "number"),
    ("Estimation Details", "estimationDetails", "text"),
]

REQUEST_CONTEXT_COLUMNS = ["Project", "Company", "Team", "T-Shirt Size", "Status"]
REQUEST_REQUIRED_FIELDS = [
    "team",
    "tShirtSize",
    "category",
    "level3Team",
    "company",
    "accessGroup",
    "salesForceBudget",
    "estimationDetails",
]


class JiraSettings:
    def __init__(
        self,
        base_api_url: str = "",
        username: str = "",
        password: str = "",
        project_query: str = "",
        request_query: str = "",
        fields: dict[str, str] | None = None,
        delay_ms: int = 0,
    ):
        self.base_api_url = base_api_url.rstrip("/")
        self.username = username
        self.password = password
        self.project_query = project_query
        self.request_query = request_query
        self.fields = {k.lower(): v for k, v in (fields or {}).items() if str(v or "").strip()}
        self.delay_ms = max(0, int(delay_ms))

    def resolve_field(self, logical_name: str) -> str:
        return self.fields.get(logical_name.lower(), logical_name)

    def is_mapped(self, logical_name: str) -> bool:
        return logical_name.lower() in self.fields

    def browse_url(self) -> str:
        idx = self.base_api_url.lower().find("/rest/")
        if idx < 0:
            return ""
        return self.base_api_url[:idx] + "/browse/"

    @classmethod
    def load(cls, config_dir: Path, delay_ms: int = 0) -> "JiraSettings":
        merged = {
            "BaseApiUrl": "",
            "Username": "",
            "Password": "",
            "ProjectQuery": "",
            "RequestQuery": "",
            "Fields": {},
        }
        for filename in ("appsettings.json", "appsettings.local.json"):
            path = config_dir / filename
            if not path.is_file():
                continue
            raw = _read_json_lenient(path)
            jira = _get_ci(raw, "Jira") or {}
            for key in ("BaseApiUrl", "Username", "Password", "ProjectQuery", "RequestQuery"):
                val = _get_ci(jira, key)
                if isinstance(val, str) and val.strip():
                    merged[key] = val.strip()
            fields = _get_ci(jira, "Fields") or {}
            if isinstance(fields, dict):
                for k, v in fields.items():
                    if isinstance(v, str) and v.strip():
                        merged["Fields"][k] = v.strip()

        env_map = {
            "JIRA_BASE_API_URL": "BaseApiUrl",
            "JIRA_USERNAME": "Username",
            "JIRA_PASSWORD": "Password",
            "JIRA_PROJECT_QUERY": "ProjectQuery",
            "JIRA_REQUEST_QUERY": "RequestQuery",
        }
        for env_name, target_key in env_map.items():
            val = os.environ.get(env_name)
            if val and val.strip():
                merged[target_key] = val.strip()

        return cls(
            base_api_url=merged["BaseApiUrl"],
            username=merged["Username"],
            password=merged["Password"],
            project_query=merged["ProjectQuery"],
            request_query=merged["RequestQuery"],
            fields=merged["Fields"],
            delay_ms=delay_ms,
        )

    def validate(self, require_project_query: bool = False) -> None:
        missing = []
        if not self.base_api_url:
            missing.append("Jira.BaseApiUrl / JIRA_BASE_API_URL")
        if not self.username:
            missing.append("Jira.Username / JIRA_USERNAME")
        if not self.password:
            missing.append("Jira.Password / JIRA_PASSWORD")
        if require_project_query and not self.project_query:
            missing.append("Jira.ProjectQuery / JIRA_PROJECT_QUERY")
        if missing:
            raise RuntimeError(
                "Eksik Jira ayarlari: "
                + ", ".join(missing)
                + ". appsettings.local.json (veya --config-dir) / ortam degiskenlerini ayarlayin."
            )


def _read_json_lenient(path: Path) -> dict:
    text = path.read_text(encoding="utf-8-sig")
    text = re.sub(r"//[^\r\n]*", "", text)
    text = re.sub(r",(\s*[}\]])", r"\1", text)
    data = json.loads(text)
    return data if isinstance(data, dict) else {}


def _get_ci(mapping: dict, key: str):
    if not isinstance(mapping, dict):
        return None
    low = key.lower()
    for k, v in mapping.items():
        if k.lower() == low:
            return v
    return None


class JiraClient:
    def __init__(self, settings: JiraSettings):
        self.settings = settings
        token = base64.b64encode(f"{settings.username}:{settings.password}".encode("ascii")).decode("ascii")
        self._auth_header = f"Basic {token}"

    def call_api(self, endpoint: str, params: dict | None = None, timeout: int = 30):
        url = f"{self.settings.base_api_url}/{endpoint.lstrip('/')}"
        if params:
            query = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
            if query:
                url = f"{url}?{query}"

        if self.settings.delay_ms > 0:
            time.sleep(self.settings.delay_ms / 1000.0)

        req = urllib.request.Request(
            url,
            headers={
                "Authorization": self._auth_header,
                "Accept": "application/json",
                "Accept-Encoding": "gzip",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                if resp.headers.get("Content-Encoding", "").lower() == "gzip":
                    raw = gzip.decompress(raw)
                return json.loads(raw.decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")[:500]
            raise RuntimeError(f"Jira API hatasi ({exc.code}) {endpoint}: {body}") from exc
        except urllib.error.URLError as exc:
            raise RuntimeError(f"Jira baglanti hatasi ({endpoint}): {exc.reason}") from exc

    def search_all(self, jql: str, fields: list[str], expand: str = "", page_size: int = PAGE_SIZE) -> list[dict]:
        fields_param = ",".join(dict.fromkeys(fields))
        issues: list[dict] = []
        start_at = 0
        while True:
            params = {
                "jql": jql,
                "fields": fields_param,
                "startAt": start_at,
                "maxResults": page_size,
            }
            if expand:
                params["expand"] = expand
            page = self.call_api("search", params=params, timeout=120)
            total = int(page.get("total") or 0)
            batch = page.get("issues") or []
            if not batch:
                break
            issues.extend(batch)
            start_at += len(batch)
            print(f"  Okunan: {len(issues)} / {total}")
            if start_at >= total:
                break
        return issues

    def get_issue(self, issue_key: str, fields: list[str], with_changelog: bool = False) -> dict | None:
        params = {"fields": ",".join(dict.fromkeys(fields))}
        if with_changelog:
            params["expand"] = "changelog"
        data = self.call_api(f"issue/{issue_key}", params=params, timeout=60)
        if not data or not data.get("fields"):
            return None
        return data

    def get_all_fields(self) -> list[dict]:
        data = self.call_api("field", timeout=30)
        return data if isinstance(data, list) else []


def parse_jira_datetime(value) -> datetime | None:
    if not value:
        return None
    text = str(value).strip()
    if not text:
        return None
    if len(text) > 6 and text[-5] in ("+", "-") and text[-4:].isdigit():
        text = text[:-2] + ":" + text[-2:]
    try:
        dt = datetime.fromisoformat(text)
        return dt.replace(tzinfo=None)
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d", "%Y-%m-%d %H:%M:%S", "%Y-%m-%d %H:%M"):
        try:
            return datetime.strptime(text[: len(fmt)], fmt)
        except ValueError:
            continue
    return None


def fmt_date(value) -> str:
    dt = parse_jira_datetime(value)
    return dt.strftime("%Y-%m-%d") if dt else ""


def fmt_datetime(value) -> str:
    dt = parse_jira_datetime(value)
    return dt.strftime("%Y-%m-%d %H:%M") if dt else ""


def fmt_datetime_sec(value) -> str:
    dt = parse_jira_datetime(value)
    return dt.strftime("%Y-%m-%d %H:%M:%S") if dt else ""


def trim_after_dash(value: str) -> str:
    text = value or ""
    idx = text.find("-")
    return text[:idx].strip() if idx >= 0 else text.strip()


def single_line(value: str) -> str:
    return " ".join((value or "").split())


def to_number(value) -> float | None:
    if value is None or value == "":
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(str(value).strip().replace(",", "."))
    except ValueError:
        return None


def to_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, list):
        parts = [to_text(item) for item in value]
        return ", ".join(p for p in parts if p)
    if isinstance(value, dict):
        text = (
            value.get("displayName")
            or value.get("value")
            or value.get("name")
            or value.get("key")
            or ""
        )
        text = str(text).strip()
        child = value.get("child")
        if isinstance(child, dict):
            child_text = to_text(child)
            if child_text:
                return f"{text} - {child_text}" if text else child_text
        return text
    return str(value).strip()


def safe_field(fields: dict, actual_field: str, sub_field: str | None = None):
    val = fields.get(actual_field)
    if val is None:
        return ""
    if sub_field is not None:
        if isinstance(val, dict):
            return val.get(sub_field) or ""
        return ""
    if isinstance(val, list):
        return to_text(val[0]) if val else ""
    return val


def parse_issue(raw: dict, settings: JiraSettings) -> dict:
    fields = raw.get("fields") or {}
    parsed = {
        "key": raw.get("key") or "",
        "statusCategory": ((fields.get("status") or {}).get("statusCategory") or {}).get("key") or "",
        "issueLinks": [],
        "subtasks": [],
    }
    for logical, sub, kind in PROJECT_FIELDS:
        actual = settings.resolve_field(logical)
        val = safe_field(fields, actual, sub)
        if kind == "number":
            parsed[logical] = to_number(val)
        elif kind == "date":
            parsed[logical] = fmt_date(val)
        elif kind == "datetime":
            parsed[logical] = parse_jira_datetime(val)
        else:
            parsed[logical] = to_text(val) if isinstance(val, (dict, list)) else str(val or "")

    for link in fields.get("issuelinks") or []:
        link_type = link.get("type") or {}
        for direction, prop in (("inward", "inwardIssue"), ("outward", "outwardIssue")):
            linked = link.get(prop)
            if not isinstance(linked, dict) or not linked.get("key"):
                continue
            lf = linked.get("fields") or {}
            parsed["issueLinks"].append({
                "linkType": link_type.get("name") or "",
                "direction": direction,
                "relation": link_type.get(direction) or "",
                "key": linked.get("key") or "",
                "summary": lf.get("summary") or "",
                "status": (lf.get("status") or {}).get("name") or "",
                "statusCategory": ((lf.get("status") or {}).get("statusCategory") or {}).get("key") or "",
                "issueType": (lf.get("issuetype") or {}).get("name") or "",
            })

    for sub in fields.get("subtasks") or []:
        if not isinstance(sub, dict) or not sub.get("key"):
            continue
        sf = sub.get("fields") or {}
        parsed["subtasks"].append({
            "key": sub.get("key") or "",
            "summary": sf.get("summary") or "",
            "status": (sf.get("status") or {}).get("name") or "",
            "statusCategory": ((sf.get("status") or {}).get("statusCategory") or {}).get("key") or "",
            "issueType": (sf.get("issuetype") or {}).get("name") or "",
        })

    return parsed


def is_closed(status: str, status_category: str) -> bool:
    return status_category == "done" or status in ("Done", "Cancelled")


def latest_milestone_date(project: dict) -> str:
    candidates = []
    for label, field_name in MILESTONE_DATES:
        d = project.get(field_name) or ""
        if d:
            candidates.append((d, label))
    if not candidates:
        return ""
    candidates.sort(key=lambda item: item[0], reverse=True)
    best_date, best_label = candidates[0]
    return f"{best_date} {best_label}"


def subtask_summary(project: dict) -> str:
    subs = project.get("subtasks") or []
    if not subs:
        return ""
    counts = Counter((s.get("issueType") or "?") for s in subs)
    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], kv[0]))
    return ", ".join(f"{name}: {cnt}" for name, cnt in ordered)


def build_report_rows(work_packages: list[tuple[dict, dict]]) -> tuple[list[dict], list[list]]:
    columns = [
        {"header": "ProjectKey", "kind": "key"},
        {"header": "Created", "kind": "date"},
        {"header": "Updated", "kind": "date"},
        {"header": "Assignee", "kind": "text"},
        {"header": "Proposal Scoping Assignee", "kind": "text"},
        {"header": "Issue Type", "kind": "text"},
        {"header": "Status", "kind": "text"},
        {"header": "Resolution", "kind": "text"},
        {"header": "Company", "kind": "text"},
        {"header": "Summary", "kind": "text"},
        {"header": "Initiative", "kind": "text"},
        {"header": "Program", "kind": "text"},
        {"header": "Group", "kind": "text"},
        {"header": "Group Manager", "kind": "text"},
        {"header": "Sponsor", "kind": "text"},
        {"header": "Bank Project Management Department", "kind": "text"},
        {"header": "Main Project", "kind": "text"},
        {"header": "Main Project Summary", "kind": "text"},
        {"header": "Main Project Link Type", "kind": "text"},
        {"header": "Links", "kind": "number"},
        {"header": "Subtasks", "kind": "text"},
        {"header": "Estimation", "kind": "number"},
        {"header": "SalesForce Budget", "kind": "number"},
        {"header": "Latest Date", "kind": "text"},
        {"header": "Actual Scope Start", "kind": "date"},
        {"header": "Actual Scope End", "kind": "date"},
        {"header": "Actual Planned Start", "kind": "date"},
        {"header": "Actual Analysis Start", "kind": "date"},
        {"header": "Actual Analysis End", "kind": "date"},
        {"header": "Dev Start", "kind": "date"},
        {"header": "Actual Dev Start", "kind": "date"},
        {"header": "Actual Dev End", "kind": "date"},
        {"header": "UAT Start", "kind": "date"},
        {"header": "UAT End", "kind": "date"},
        {"header": "Actual UAT Start", "kind": "date"},
        {"header": "Actual UAT End", "kind": "date"},
        {"header": "Actual Pre-Prod Start", "kind": "date"},
        {"header": "Actual Pre-Prod End", "kind": "date"},
        {"header": "Actual Prod Date", "kind": "date"},
        {"header": "Prod Date", "kind": "date"},
        {"header": "Proposal Scoping Task", "kind": "key"},
        {"header": "Proposal Scoping Created", "kind": "date"},
        {"header": "Proposal Scoping Resolved", "kind": "date"},
        {"header": "Error Message", "kind": "text"},
    ]

    rows = []
    for project, scoping in work_packages:
        inward = next((l for l in project.get("issueLinks", []) if l.get("direction") == "inward"), None)
        created_dt = project.get("created")
        updated_dt = project.get("updated")
        ps_created_dt = scoping.get("created")
        ps_resolved_dt = scoping.get("resolutiondate")
        rows.append([
            project.get("key") or "",
            created_dt.strftime("%Y-%m-%d") if isinstance(created_dt, datetime) else "",
            updated_dt.strftime("%Y-%m-%d") if isinstance(updated_dt, datetime) else "",
            trim_after_dash(project.get("assignee") or ""),
            trim_after_dash(scoping.get("assignee") or ""),
            project.get("issuetype") or "",
            project.get("status") or "",
            project.get("resolution") or "",
            project.get("company") or "",
            project.get("summary") or "",
            project.get("initiative") or "",
            project.get("program") or "",
            project.get("group") or "",
            project.get("groupManager") or "",
            project.get("sponsor") or "",
            project.get("bankProjectManagementDepartment") or "",
            inward.get("key", "") if inward else "",
            single_line(inward.get("summary", "")) if inward else "",
            inward.get("linkType", "") if inward else "",
            len(project.get("issueLinks") or []),
            subtask_summary(project),
            scoping.get("estimation"),
            scoping.get("salesForceBudget"),
            latest_milestone_date(project),
            project.get("actualScopeStart") or "",
            project.get("actualScopeEnd") or "",
            project.get("actualPlannedStart") or "",
            project.get("actualAnalysisStart") or "",
            project.get("actualAnalysisEnd") or "",
            project.get("developmentStart") or "",
            project.get("actualDevelopmentStart") or "",
            project.get("actualDevelopmentEnd") or "",
            project.get("uatStart") or "",
            project.get("uatEnd") or "",
            project.get("actualUatStart") or "",
            project.get("actualUatEnd") or "",
            project.get("actualPreProdStart") or "",
            project.get("actualPreProdEnd") or "",
            project.get("actualProdDate") or "",
            project.get("prodDate") or "",
            scoping.get("key") or "",
            ps_created_dt.strftime("%Y-%m-%d") if isinstance(ps_created_dt, datetime) else "",
            ps_resolved_dt.strftime("%Y-%m-%d") if isinstance(ps_resolved_dt, datetime) else "",
            "",
        ])
    return columns, rows


def build_relations_rows(projects: list[dict]) -> tuple[list[dict], list[list]]:
    columns = [
        {"header": "ProjectKey", "kind": "key"},
        {"header": "Kind", "kind": "text"},
        {"header": "LinkType", "kind": "text"},
        {"header": "Direction", "kind": "text"},
        {"header": "RelatedKey", "kind": "key"},
        {"header": "RelatedSummary", "kind": "text"},
        {"header": "RelatedIssueType", "kind": "text"},
        {"header": "RelatedStatus", "kind": "text"},
        {"header": "RelatedStatusCategory", "kind": "text"},
        {"header": "LinkDescription", "kind": "text"},
    ]
    rows = []
    seen = set()
    for project in projects:
        key = project.get("key") or ""
        if not key or key in seen:
            continue
        seen.add(key)
        parent = project.get("parent") or ""
        if parent:
            rows.append([key, "parent", "", "", parent, "", "", "", "", ""])
        for link in project.get("issueLinks") or []:
            rows.append([
                key,
                "link",
                link.get("linkType") or "",
                link.get("direction") or "",
                link.get("key") or "",
                link.get("summary") or "",
                link.get("issueType") or "",
                link.get("status") or "",
                link.get("statusCategory") or "",
                link.get("relation") or "",
            ])
        for sub in project.get("subtasks") or []:
            rows.append([
                key,
                "subtask",
                "",
                "",
                sub.get("key") or "",
                sub.get("summary") or "",
                sub.get("issueType") or "",
                sub.get("status") or "",
                sub.get("statusCategory") or "",
                "",
            ])
    return columns, rows


def extract_changes(changelog: dict | None, date_fields: set[str]) -> list[list]:
    if not isinstance(changelog, dict):
        return []
    entries = []
    for history in changelog.get("histories") or []:
        changed = fmt_datetime_sec(history.get("created"))
        author = (history.get("author") or {}).get("displayName") or ""
        for item in history.get("items") or []:
            field = item.get("field") or ""
            is_status = field.lower() == "status"
            if not is_status and field.lower() not in date_fields:
                continue
            if is_status:
                val_from = item.get("fromString") or ""
                val_to = item.get("toString") or ""
            else:
                val_from = _raw_change_date(item.get("from")) or (item.get("fromString") or "")
                val_to = _raw_change_date(item.get("to")) or (item.get("toString") or "")
            entries.append((changed, author, field, val_from, val_to))
    entries.sort(key=lambda e: e[0])
    return [list(e) for e in entries]


def _raw_change_date(value) -> str:
    if not value:
        return ""
    text = str(value).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        return text
    dt = parse_jira_datetime(text)
    return dt.strftime("%Y-%m-%d %H:%M:%S") if dt else text


def parse_estimation_details(text: str) -> tuple[list[tuple[str, int]], list[str]]:
    by_person: dict[str, int] = {}
    problems: list[str] = []
    for raw_line in (text or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        colon = line.rfind(":")
        person = line[:colon].strip() if colon > 0 else ""
        number = line[colon + 1 :].strip() if colon > 0 else ""
        if not person or not number.isdigit():
            problems.append(line)
            continue
        man_days = int(number)
        if man_days == 0:
            continue
        by_person[person] = by_person.get(person, 0) + man_days
    return list(by_person.items()), problems


def write_excel_com(out_path: Path, sheets: list[dict], browse_url: str = "") -> dict:
    if not EXCEL_WRITE_PS1.is_file():
        raise RuntimeError(f"PowerShell scripti bulunamadi: {EXCEL_WRITE_PS1}")
    out_abs = out_path.resolve()
    out_abs.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(
        mode="w",
        encoding="utf-8",
        suffix=".json",
        prefix="jira_excel_",
        delete=False,
    ) as tmp:
        json.dump({"browseUrl": browse_url, "sheets": sheets}, tmp, ensure_ascii=False)
        spec_path = Path(tmp.name)

    try:
        payload = {"specPath": str(spec_path), "outPath": str(out_abs)}
        result = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(EXCEL_WRITE_PS1),
            ],
            input=json.dumps(payload, ensure_ascii=True),
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=EXCEL_TIMEOUT_SECONDS,
        )
        if result.returncode != 0:
            err = (result.stderr or result.stdout or "").strip()
            if "NO_EXCEL_COM" in err:
                raise RuntimeError("Excel COM (Excel.Application) bulunamadi.")
            raise RuntimeError(f"Excel COM hatasi: {err or 'bilinmeyen hata'}")
        out = (result.stdout or "").strip()
        return json.loads(out) if out else {"ok": True, "path": str(out_abs)}
    finally:
        try:
            spec_path.unlink(missing_ok=True)
        except OSError:
            pass


def run_export(settings: JiraSettings, args: argparse.Namespace) -> int:
    settings.validate(require_project_query=True)
    client = JiraClient(settings)
    started_at = datetime.now()

    date_fields: set[str] = set()
    if not args.no_changes:
        print("Jira alan tanimlari okunuyor (/field)...")
        for f in client.get_all_fields():
            schema_type = ((f.get("schema") or {}).get("type") or "").lower()
            if schema_type in ("date", "datetime"):
                if f.get("id"):
                    date_fields.add(str(f["id"]).lower())
                if f.get("name"):
                    date_fields.add(str(f["name"]).lower())

    scoping_fields = [
        *SCOPING_STANDARD_FIELDS,
        settings.resolve_field("estimation"),
        settings.resolve_field("salesForceBudget"),
    ]
    print(f"Scoping issue'lari araniyor: {settings.project_query}")
    raw_scopings = client.search_all(settings.project_query, scoping_fields)
    scopings = [parse_issue(item, settings) for item in raw_scopings]
    with_parent = [s for s in scopings if s.get("parent")]
    parent_keys = list(dict.fromkeys(s["parent"] for s in with_parent))
    print(f"Parent'i olan scoping sayisi: {len(with_parent)} (benzersiz proje: {len(parent_keys)})")

    # Light activity check for active vs full mode.
    activity: dict[str, dict] = {}
    for i in range(0, len(parent_keys), KEY_BATCH_SIZE):
        batch = parent_keys[i : i + KEY_BATCH_SIZE]
        jql = f"key in ({', '.join(batch)})"
        for item in client.search_all(jql, ["updated", "status", "resolutiondate"], page_size=KEY_BATCH_SIZE):
            f = item.get("fields") or {}
            st = f.get("status") or {}
            activity[item["key"]] = {
                "updated": parse_jira_datetime(f.get("updated")),
                "status": st.get("name") or "",
                "statusCategory": (st.get("statusCategory") or {}).get("key") or "",
                "resolved": parse_jira_datetime(f.get("resolutiondate")),
            }

    closed_since = started_at - timedelta(days=args.closed_days)
    selected = []
    for s in with_parent:
        act = activity.get(s["parent"])
        if not act:
            continue
        if args.full or not is_closed(act["status"], act["statusCategory"]):
            selected.append(s)
            continue
        ref_dt = act["resolved"] or act["updated"]
        if ref_dt and ref_dt >= closed_since:
            selected.append(s)

    mode = "Full" if args.full else "Active"
    print(f"Mod: {mode} | Secilen work package: {len(selected)} / {len(with_parent)}")

    project_field_ids = [
        "key",
        *(settings.resolve_field(name) for name, _, _ in PROJECT_FIELDS),
        "issuelinks",
        "subtasks",
    ]
    selected_parent_keys = list(dict.fromkeys(s["parent"] for s in selected))
    projects_by_key: dict[str, dict] = {}
    changes_by_key: dict[str, list[list]] = {}

    for idx, key in enumerate(selected_parent_keys, start=1):
        print(f"  Proje [{idx}/{len(selected_parent_keys)}]: {key}")
        try:
            raw_issue = client.get_issue(key, project_field_ids, with_changelog=not args.no_changes)
        except Exception as exc:
            print(f"  UYARI: {key} okunamadi: {exc}", file=sys.stderr)
            continue
        if not raw_issue:
            continue
        projects_by_key[key] = parse_issue(raw_issue, settings)
        if not args.no_changes:
            changes_by_key[key] = extract_changes(raw_issue.get("changelog"), date_fields)

    work_packages = [(projects_by_key[s["parent"]], s) for s in selected if s["parent"] in projects_by_key]
    exported_projects = list(dict.fromkeys(p["key"] for p, _ in work_packages))

    report_cols, report_rows = build_report_rows(work_packages)
    rel_cols, rel_rows = build_relations_rows([projects_by_key[k] for k in exported_projects])

    change_rows = []
    for key in exported_projects:
        for ch in changes_by_key.get(key, []):
            change_rows.append([key, *ch])

    meta_sheet = {
        "name": "Meta",
        "autoFilter": False,
        "freezeHeader": False,
        "columns": [
            {"header": "Key", "kind": "text"},
            {"header": "Value", "kind": "text"},
        ],
        "rows": [
            ["ExportedAt", started_at.strftime("%Y-%m-%d %H:%M:%S")],
            ["Mode", mode],
            ["ProjectQuery", settings.project_query],
            ["WorkPackages", str(len(work_packages))],
            ["ProjectIssues", str(len(exported_projects))],
            ["ChangeRows", str(len(change_rows))],
        ],
    }
    sheets = [
        meta_sheet,
        {
            "name": "Report",
            "autoFilter": True,
            "freezeHeader": True,
            "columns": report_cols,
            "rows": report_rows,
        },
        {
            "name": "Relations",
            "autoFilter": True,
            "freezeHeader": True,
            "columns": rel_cols,
            "rows": rel_rows,
        },
    ]
    if not args.no_changes:
        sheets.append({
            "name": "Changes",
            "autoFilter": True,
            "freezeHeader": True,
            "columns": [
                {"header": "ProjectKey", "kind": "key"},
                {"header": "Changed", "kind": "text"},
                {"header": "Author", "kind": "text"},
                {"header": "Field", "kind": "text"},
                {"header": "From", "kind": "text"},
                {"header": "To", "kind": "text"},
            ],
            "rows": change_rows,
        })

    if args.output:
        out_path = Path(args.output)
    else:
        suffix = "full" if args.full else "active"
        out_path = Path("output") / f"projects-{started_at:%Y%m%d-%H%M%S}-{suffix}.xlsx"

    print(f"Excel COM ile yaziliyor: {out_path}")
    info = write_excel_com(out_path, sheets, browse_url=settings.browse_url())
    print(f"Tamamlandi: {info.get('path')} ({len(work_packages)} work package, {len(rel_rows)} relation)")
    return 0


def run_requests(settings: JiraSettings, args: argparse.Namespace) -> int:
    settings.validate(require_project_query=False)
    jql = args.jql or settings.request_query
    if not jql:
        raise RuntimeError("Jira.RequestQuery bos. appsettings.local.json icinde tanimlayin veya --jql verin.")
    unmapped = [f for f in REQUEST_REQUIRED_FIELDS if not settings.is_mapped(f)]
    if unmapped:
        raise RuntimeError(f"Jira.Fields eslesmesi eksik: {', '.join(unmapped)}")

    client = JiraClient(settings)
    started_at = datetime.now()
    fields = [settings.resolve_field(f) for _, f, _ in REQUEST_COLUMNS]
    print(f"Request issue'lari araniyor: {jql}")
    raw_issues = client.search_all(jql, fields)

    req_cols = [
        *({"header": h, "kind": k} for h, _, k in REQUEST_COLUMNS),
        {"header": "Estimation Total", "kind": "number"},
        {"header": "Estimation Problems", "kind": "text"},
    ]
    req_rows = []
    est_rows = []
    by_person_days: dict[str, int] = {}
    by_person_reqs: dict[str, int] = {}

    est_field_id = settings.resolve_field("estimationDetails")
    for issue in raw_issues:
        f = issue.get("fields") or {}
        key = issue.get("key") or ""
        row_map = {}
        row = []
        for header, logical, kind in REQUEST_COLUMNS:
            if kind == "key":
                val = key
            else:
                raw_val = f.get(settings.resolve_field(logical))
                if kind == "datetime":
                    val = fmt_datetime(raw_val)
                elif kind == "number":
                    val = to_number(raw_val)
                else:
                    val = to_text(raw_val)
            row.append(val)
            row_map[header] = val

        est_text = to_text(f.get(est_field_id))
        estimates, problems = parse_estimation_details(est_text)
        total_days = sum(days for _, days in estimates) if estimates else None
        row.append(total_days)
        row.append("\n".join(problems))
        req_rows.append(row)

        created_dt = parse_jira_datetime(f.get(settings.resolve_field("created")))
        c_date = created_dt.strftime("%Y-%m-%d") if created_dt else ""
        c_year = created_dt.year if created_dt else None
        c_month = created_dt.strftime("%Y-%m") if created_dt else ""

        for person, man_days in estimates:
            est_rows.append([
                key,
                person,
                man_days,
                c_date,
                c_year,
                c_month,
                *(row_map.get(col, "") for col in REQUEST_CONTEXT_COLUMNS),
            ])
            by_person_days[person] = by_person_days.get(person, 0) + man_days
            by_person_reqs[person] = by_person_reqs.get(person, 0) + 1

    person_rows = sorted(
        ([p, by_person_days[p], by_person_reqs[p]] for p in by_person_days),
        key=lambda r: (-r[1], r[0]),
    )

    sheets = [
        {
            "name": "By Person",
            "autoFilter": True,
            "freezeHeader": True,
            "columns": [
                {"header": "Person", "kind": "text"},
                {"header": "Total Man-Days", "kind": "number"},
                {"header": "Requests", "kind": "number"},
            ],
            "rows": person_rows,
        },
        {
            "name": "Requests",
            "autoFilter": True,
            "freezeHeader": True,
            "columns": req_cols,
            "rows": req_rows,
        },
        {
            "name": "Estimates",
            "autoFilter": True,
            "freezeHeader": True,
            "columns": [
                {"header": "Key", "kind": "key"},
                {"header": "Person", "kind": "text"},
                {"header": "Man-Days", "kind": "number"},
                {"header": "Created", "kind": "date"},
                {"header": "Created Year", "kind": "number"},
                {"header": "Created Month", "kind": "text"},
                *({"header": col, "kind": "text"} for col in REQUEST_CONTEXT_COLUMNS),
            ],
            "rows": est_rows,
        },
    ]

    out_path = Path(args.output) if args.output else Path("output") / f"requests-{started_at:%Y%m%d-%H%M%S}.xlsx"
    print(f"Excel COM ile yaziliyor: {out_path}")
    info = write_excel_com(out_path, sheets, browse_url=settings.browse_url())
    print(f"Tamamlandi: {info.get('path')} ({len(req_rows)} request, {len(est_rows)} estimate)")
    return 0


def run_dumpfields(settings: JiraSettings, args: argparse.Namespace) -> int:
    settings.validate(require_project_query=False)
    fields = JiraClient(settings).get_all_fields()
    if args.custom:
        fields = [f for f in fields if f.get("custom")]
    fields.sort(key=lambda f: (not bool(f.get("custom")), (f.get("name") or "").lower()))

    print(f"{len(fields)} alan:")
    print(f"  {'ID':<22} {'CUSTOM':<6} {'TYPE':<14} NAME")
    for f in fields:
        schema = f.get("schema") or {}
        stype = schema.get("type") or ""
        if schema.get("items"):
            stype = f"{stype}<{schema['items']}>"
        print(f"  {str(f.get('id') or ''):<22} {('yes' if f.get('custom') else 'no'):<6} {stype:<14} {f.get('name') or ''}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--config-dir",
        default=argparse.SUPPRESS,
        help="appsettings.json / appsettings.local.json dizini (varsayilan: jira.py dizini)",
    )
    common.add_argument(
        "--delay-ms",
        type=int,
        default=argparse.SUPPRESS,
        help="Her Jira istegi oncesi bekleme suresi, ms (varsayilan: 0)",
    )

    parser = argparse.ArgumentParser(
        description="Jira Exporter (Python + Excel COM): projeleri ve request'leri Excel'e aktarir."
    )
    parser.add_argument(
        "--config-dir",
        default=str(Path(__file__).resolve().parent),
        help="appsettings.json / appsettings.local.json dizini (varsayilan: jira.py dizini)",
    )
    parser.add_argument(
        "--delay-ms",
        type=int,
        default=0,
        help="Her Jira istegi oncesi bekleme suresi, ms (varsayilan: 0)",
    )

    sub = parser.add_subparsers(dest="command")

    p_exp = sub.add_parser("export", parents=[common], help="Work package, Relations ve Changes sekmeleriyle Excel uretir.")
    p_exp.add_argument("--full", action="store_true", help="Tum projeleri dahil et (varsayilan: aktif + son 14 gun).")
    p_exp.add_argument("--closed-days", type=int, default=ACTIVE_CLOSED_DAYS, help="Aktif modda kapali proje gun limiti.")
    p_exp.add_argument("--no-changes", action="store_true", help="Changelog (Changes sekmesi) cekmeden daha hizli calis.")
    p_exp.add_argument("--output", help="Cikti .xlsx dosya yolu.")

    p_req = sub.add_parser("requests", parents=[common], help="RequestQuery (veya --jql) sonuclarini Excel'e aktarir.")
    p_req.add_argument("--jql", help="Tek seferlik JQL sorgusu.")
    p_req.add_argument("--output", help="Cikti .xlsx dosya yolu.")

    p_dump = sub.add_parser("dumpfields", parents=[common], help="Jira alan tanimlarini (/field) listeler.")
    p_dump.add_argument("--custom", action="store_true", help="Sadece ozel alanlari (custom) goster.")

    return parser


def main(argv: list[str] | None = None) -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    parser = build_parser()
    args = parser.parse_args(sys.argv[1:] if argv is None else argv)
    if not args.command:
        parser.print_help()
        return 0

    settings = JiraSettings.load(Path(args.config_dir), delay_ms=args.delay_ms)
    if args.command == "export":
        return run_export(settings, args)
    if args.command == "requests":
        return run_requests(settings, args)
    if args.command == "dumpfields":
        return run_dumpfields(settings, args)
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\nDurduruldu.")
        sys.exit(130)
    except Exception as exc:
        print(f"Hata: {exc}", file=sys.stderr)
        sys.exit(1)
