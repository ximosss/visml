import json
from pathlib import Path

from starlette.testclient import TestClient

from visml import app as visml_app
from visml import cli, notes

PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x02\x00\x00\x00\x90wS\xde\x00\x00\x00\x0cIDATx\x9cc`\x00\x00\x00\x02\x00\x01"
    b"\xe2!\xbc3\x00\x00\x00\x00IEND\xaeB`\x82"
)
GIF_1X1 = b"GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;"
WEBP_HEADER = b"RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00\x30\x01\x00\x9d\x01\x2a\x01\x00\x01\x00\x00"
JPEG_BYTES = (
    b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00\xff\xd9"
)


def test_note_asset_upload_serve_and_etag(isolated_storage):
    client = TestClient(visml_app.create_app())
    headers = {"Host": "127.0.0.1:7861"}

    # Upload PNG scoped next to a note
    resp = client.post(
        "/api/vis/v1/notes-assets",
        params={"note_path": "projects/p/notes/report.md", "filename": "plot.png"},
        content=PNG_1X1,
        headers={**headers, "Content-Type": "image/png"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["path"].startswith("projects/p/notes/assets/")
    assert body["path"].endswith(".png")
    assert body["relative_path"].startswith("assets/")
    assert body["mime"] == "image/png"
    assert body["size_bytes"] == len(PNG_1X1)

    # Idempotent re-upload returns identical path
    resp2 = client.post(
        "/api/vis/v1/notes-assets",
        params={"note_path": "projects/p/notes/report.md"},
        content=PNG_1X1,
        headers=headers,
    )
    assert resp2.status_code == 200
    assert resp2.json()["path"] == body["path"]

    # GET serves verified bytes + strict security headers + ETag 304
    get_resp = client.get(f"/api/vis/v1/notes-assets/{body['path']}", headers=headers)
    assert get_resp.status_code == 200
    assert get_resp.content == PNG_1X1
    assert get_resp.headers["content-type"] == "image/png"
    assert get_resp.headers["x-content-type-options"] == "nosniff"
    assert "sandbox" in get_resp.headers["content-security-policy"]
    etag = get_resp.headers["etag"]

    not_mod = client.get(
        f"/api/vis/v1/notes-assets/{body['path']}",
        headers={**headers, "If-None-Match": etag},
    )
    assert not_mod.status_code == 304

    # All supported raster formats work
    for payload, expected_mime in (
        (GIF_1X1, "image/gif"),
        (WEBP_HEADER, "image/webp"),
        (JPEG_BYTES, "image/jpeg"),
    ):
        r = client.post("/api/vis/v1/notes-assets", content=payload, headers=headers)
        assert r.status_code == 200
        assert r.json()["mime"] == expected_mime


def test_note_asset_direct_agent_write_and_security_guards(isolated_storage, tmp_path):
    client = TestClient(visml_app.create_app())
    headers = {"Host": "127.0.0.1:7861"}

    # External agent writes PNG directly next to a note on disk
    direct_path = (
        Path(isolated_storage)
        / "notes"
        / "projects"
        / "p"
        / "notes"
        / "figures"
        / "loss.png"
    )
    direct_path.parent.mkdir(parents=True, exist_ok=True)
    direct_path.write_bytes(PNG_1X1)
    r = client.get(
        "/api/vis/v1/notes-assets/projects/p/notes/figures/loss.png", headers=headers
    )
    assert r.status_code == 200
    assert r.content == PNG_1X1

    # SVG upload rejected (XSS prevention)
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    r_svg = client.post(
        "/api/vis/v1/notes-assets",
        content=svg,
        headers={**headers, "Content-Type": "image/svg+xml"},
    )
    assert r_svg.status_code == 400

    # Fake PNG (HTML payload renamed .png on disk) rejected on read
    fake = Path(isolated_storage) / "notes" / "projects" / "p" / "notes" / "fake.png"
    fake.write_bytes(b"<html><body>not an image</body></html>")
    r_fake = client.get(
        "/api/vis/v1/notes-assets/projects/p/notes/fake.png", headers=headers
    )
    assert r_fake.status_code == 400

    # Symlink asset rejected fail-closed
    outside = tmp_path / "secret.png"
    outside.write_bytes(PNG_1X1)
    sym = Path(isolated_storage) / "notes" / "projects" / "p" / "notes" / "link.png"
    sym.symlink_to(outside)
    r_sym = client.get(
        "/api/vis/v1/notes-assets/projects/p/notes/link.png", headers=headers
    )
    assert r_sym.status_code == 400

    # Path traversal & .git access rejected
    assert (
        client.get(
            "/api/vis/v1/notes-assets/.git/config.png", headers=headers
        ).status_code
        == 400
    )
    assert (
        client.get("/api/vis/v1/notes-assets/missing.png", headers=headers).status_code
        == 404
    )

    # Oversized upload rejected with 413
    r_big = client.post(
        "/api/vis/v1/notes-assets",
        content=b"\x89PNG\r\n\x1a\n" + b"\x00" * notes.MAX_NOTE_ASSET_BYTES,
        headers=headers,
    )
    assert r_big.status_code == 413


def test_cli_note_asset_offline_and_git_clean(isolated_storage, tmp_path, capsys):
    src_img = tmp_path / "curve.png"
    src_img.write_bytes(PNG_1X1)

    capsys.readouterr()
    rc = cli.main(
        [
            "--data-dir",
            isolated_storage,
            "note",
            "asset",
            "--file",
            str(src_img),
            "--path",
            "projects/p/notes/findings.md",
            "--offline",
        ]
    )
    assert rc == 0
    out = json.loads(capsys.readouterr().out)
    assert out["path"].startswith("projects/p/notes/assets/")
    assert out["relative_path"].startswith("assets/")
    saved = Path(isolated_storage) / "notes" / out["path"]
    assert saved.read_bytes() == PNG_1X1

    # Writing the note commits only the .md file, never the binary image
    notes.write_note(
        "projects/p/notes/findings.md",
        f"# Findings\n\n![Curve]({out['relative_path']})\n",
        force=True,
    )
    import subprocess

    tracked = subprocess.check_output(
        ["git", "-C", str(Path(isolated_storage) / "notes"), "ls-files"],
        text=True,
    ).splitlines()
    assert "projects/p/notes/findings.md" in tracked
    assert out["path"] not in tracked


def test_note_asset_list_rename_backlinks_and_delete(isolated_storage, capsys):
    client = TestClient(visml_app.create_app())
    headers = {"Host": "127.0.0.1:7861"}

    # Upload 2 PNGs under project p (one referenced by a note, one unused)
    up1 = client.post(
        "/api/vis/v1/notes-assets",
        params={"note_path": "projects/p/notes/report.md"},
        content=PNG_1X1,
        headers=headers,
    ).json()
    up2 = client.post(
        "/api/vis/v1/notes-assets",
        params={"note_path": "projects/p/notes/report.md"},
        content=GIF_1X1,
        headers=headers,
    ).json()

    notes.write_note(
        "projects/p/notes/report.md",
        f'# Report\n\n![Curve]({up1["relative_path"]} "loss")\n',
        force=True,
    )

    # GET /notes-assets?project=p lists both with accurate referenced_by
    listed = client.get(
        "/api/vis/v1/notes-assets", params={"project": "p"}, headers=headers
    )
    assert listed.status_code == 200
    items = {item["path"]: item for item in listed.json()}
    assert items[up1["path"]]["referenced_by"] == ["projects/p/notes/report.md"]
    assert items[up2["path"]]["referenced_by"] == []

    # Rename PNG with update_references=True -> rewrites Markdown link automatically
    new_png_path = "projects/p/notes/assets/loss-curve.png"
    ren = client.post(
        "/api/vis/v1/notes-assets/rename",
        json={
            "old_path": up1["path"],
            "new_path": new_png_path,
            "update_references": True,
        },
        headers=headers,
    )
    assert ren.status_code == 200
    assert ren.json()["path"] == new_png_path
    assert ren.json()["updated_notes"] == ["projects/p/notes/report.md"]
    assert (
        '![Curve](assets/loss-curve.png "loss")'
        in notes.read_note("projects/p/notes/report.md")["text"]
    )

    # Reject format mismatch on rename (.png -> .gif)
    bad_ext = client.post(
        "/api/vis/v1/notes-assets/rename",
        json={
            "old_path": new_png_path,
            "new_path": "projects/p/notes/assets/wrong.gif",
        },
        headers=headers,
    )
    assert bad_ext.status_code == 400

    # Delete unused GIF -> succeeds; deleting last asset prunes empty assets/ dir
    del1 = client.delete(f"/api/vis/v1/notes-assets/{up2['path']}", headers=headers)
    assert del1.status_code == 200
    assert del1.json()["deleted"] is True

    # CLI assets list + asset-delete offline
    capsys.readouterr()
    assert (
        cli.main(
            [
                "--data-dir",
                isolated_storage,
                "note",
                "assets",
                "--project",
                "p",
                "--offline",
            ]
        )
        == 0
    )
    cli_items = json.loads(capsys.readouterr().out)
    assert [i["path"] for i in cli_items] == [new_png_path]

    assert (
        cli.main(
            [
                "--data-dir",
                isolated_storage,
                "note",
                "asset-delete",
                "--path",
                new_png_path,
                "--offline",
            ]
        )
        == 0
    )
    assert json.loads(capsys.readouterr().out)["deleted"] is True
    assert not (
        Path(isolated_storage) / "notes" / "projects" / "p" / "notes" / "assets"
    ).exists()


def test_note_asset_rename_preserves_alt_parens_spaces_and_case_only_rename(
    isolated_storage,
):
    saved = notes.save_note_asset(PNG_1X1, note_path="projects/p/notes/report.md")
    notes.write_note(
        "projects/p/notes/report.md",
        "\n".join(
            [
                "# Report",
                "",
                f'![Loss curve (seed 42)]({saved["relative_path"]} "run-1")',
                f'<img src="{saved["relative_path"]}" width="420" alt="loss" />',
            ]
        )
        + "\n",
        force=True,
    )

    # Rename to a filename with spaces -> alt text parentheses stay intact and dest uses <...>
    spaced_path = "projects/p/notes/assets/loss curve (v2).png"
    res1 = notes.rename_note_asset(saved["path"], spaced_path, update_references=True)
    assert res1["path"] == spaced_path
    assert res1["updated_notes"] == ["projects/p/notes/report.md"]
    text1 = notes.read_note("projects/p/notes/report.md")["text"]
    assert '![Loss curve (seed 42)](<assets/loss curve (v2).png> "run-1")' in text1
    assert '<img src="assets/loss curve (v2).png" width="420" alt="loss" />' in text1

    # Case-only rename must update both disk casing and note links even on case-insensitive FS
    upper_path = "projects/p/notes/assets/Loss Curve (V2).png"
    res2 = notes.rename_note_asset(spaced_path, upper_path, update_references=True)
    assert res2["path"] == upper_path
    assert res2["updated_notes"] == ["projects/p/notes/report.md"]
    assets_dir = (
        Path(isolated_storage) / "notes" / "projects" / "p" / "notes" / "assets"
    )
    assert [p.name for p in assets_dir.iterdir()] == ["Loss Curve (V2).png"]
    text2 = notes.read_note("projects/p/notes/report.md")["text"]
    assert '![Loss curve (seed 42)](<assets/Loss Curve (V2).png> "run-1")' in text2
    assert '<img src="assets/Loss Curve (V2).png" width="420" alt="loss" />' in text2
