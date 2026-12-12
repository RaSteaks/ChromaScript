"""Real migration, per-project writes and standalone folder recovery without rendering."""
import json
import shutil
import sqlite3
from pathlib import Path

import pytest

from chromascript import project_storage
from chromascript.audio import AudioClip, AudioSynthesis, AudioTimeline
from chromascript.errors import ChromaError
from chromascript.exports import publish_bundle
from chromascript.images import file_hash
from chromascript.operations import execute
from chromascript.project_storage import migrate
from chromascript.service import Service
from chromascript.store import Store
from chromascript.subtitles import ProjectSubtitles


def fixture(root):
    service = Service(root)
    pid = service.create_project('相机：配乐 / 项目', 'Finder project')['project']['id']
    scene = service.create_scene(pid)
    motion = service.create_motion_scene(pid, engine='remotion-sdr-v1')
    asset = service.create_audio(pid, '音乐素材', AudioSynthesis(duration_seconds=1))['asset']
    track = service.set_project_audio(pid, '0', AudioTimeline(clips=[AudioClip(asset_id=asset['id'])]))
    other = service.create_project('Another')['project']['id']
    return service, pid, scene, motion, asset, track, other


def test_migrate_records_media_and_future_writes(tmp_path):
    service, pid, scene, motion, asset, track, other = fixture(tmp_path / 'workspace')
    with service.store.connect() as db:
        before = db.execute('SELECT kind,id,data FROM records').fetchall()
    report = migrate(service.store)
    assert len(report['projects']) == 2
    folder = service.store.project_directory(pid)
    assert folder.name.startswith('相机 配乐   项目') or pid[:8] in folder.name
    assert (folder / 'project.sqlite3').is_file()
    assert len(list((folder / '作品').glob('*/source.*'))) == 2
    assert service.get_scene(scene['record']['id'])['scene'] == scene['scene']
    assert service.get_motion_scene(motion['record']['id'])['scene'] == motion['scene']
    assert service.get_project_audio(pid)['revision_id'] == track['revision_id']
    assert file_hash(service.store.file(asset['relative_path'])) == asset['sha256']
    assert service.store.file(asset['relative_path']).is_relative_to(folder)
    with service.store.connect() as db:
        assert db.execute("SELECT count(*) FROM records WHERE kind='project'").fetchone()[0] == 0
    all_rows = []
    for owner in service.store.database_owners():
        with service.store.connect(owner) as db:
            all_rows.extend(db.execute('SELECT kind,id,data FROM records').fetchall())
    assert set(all_rows) == set(before)
    new = service.create_audio(pid, '新增素材', AudioSynthesis(duration_seconds=0.5))['asset']
    assert service.store.file(new['relative_path']).is_relative_to(folder)
    with sqlite3.connect(folder / 'project.sqlite3') as db:
        assert db.execute("SELECT count(*) FROM records WHERE kind='audio_asset'").fetchone()[0] == 2
    new_project = service.create_project('New after migration')['project']['id']
    assert service.store.project_directory(new_project).is_dir()
    service.create_scene(new_project)
    assert service.get_project_audio(other)['assets'] == []
    assert migrate(service.store)['already_migrated']


def test_folder_move_offline_and_portable_restore(tmp_path):
    service, pid, scene, motion, asset, track, other = fixture(tmp_path / 'workspace')
    migrate(service.store)
    original = service.store.project_directory(pid)
    renamed = original.with_name('手动重命名项目')
    original.rename(renamed)
    assert service.store.project_directory(pid) == renamed
    assert file_hash(service.store.file(asset['relative_path'])) == asset['sha256']
    result = service.export_project_folder(pid, str(tmp_path / 'portable'))
    assert result['missing_paths'] == []
    with pytest.raises(ChromaError):
        service.export_project_folder(pid, str(tmp_path / 'portable'))
    new_root = tmp_path / 'new-workspace'
    new_store = Store(new_root)
    migrate(new_store)
    (new_root / '项目').mkdir(exist_ok=True)
    shutil.copytree(tmp_path / 'portable', new_root / '项目' / '恢复的项目')
    restored = Service(new_root)
    assert restored.get_scene(scene['record']['id'])['scene'] == scene['scene']
    assert file_hash(restored.store.file(asset['relative_path'])) == asset['sha256']
    renamed.rename(tmp_path / 'removed')
    with pytest.raises(ChromaError, match='不存在|缺失'):
        service.get_project(pid)
    assert not renamed.exists()


@pytest.mark.parametrize('name', ['Sequence #1', 'Take %20'])
def test_sqlite_uri_preserves_names_across_migration_and_finder_move(tmp_path, name):
    service = Service(tmp_path)
    pid = service.create_project(name)['project']['id']
    service.create_project('Other')
    asset = service.create_audio(pid, 'Voice', AudioSynthesis(duration_seconds=0.5))['asset']
    migrate(service.store)
    assert Service(tmp_path).list_projects()['total'] == 2
    folder = service.store.project_directory(pid)
    folder.rename(folder.with_name(name + ' ? #2'))
    reopened = Service(tmp_path)
    assert file_hash(reopened.store.file(asset['relative_path'])) == asset['sha256']
    reopened.update_project(pid, description='edited')
    assert reopened.get_project(pid)['project']['description'] == 'edited'


def test_workspace_scans_discover_each_folder_once_and_observe_moves(tmp_path, monkeypatch):
    service = Service(tmp_path)
    projects = [service.create_project(str(n))['project']['id'] for n in range(6)]
    migrate(service.store)
    for pid in projects:
        service.store.put('job', pid, {'id': pid, 'project_id': pid, 'status': 'completed'})
    original = project_storage._project_folder_id
    visits = []

    def count(folder):
        visits.append(folder)
        return original(folder)

    monkeypatch.setattr(project_storage, '_project_folder_id', count)
    assert service.list_projects(limit=1)['total'] == len(projects)
    assert len(visits) == len(projects)
    moved = visits[0].with_name('moved')
    visits[0].rename(moved)
    visits.clear()
    notified = []
    service.store.on_job_change = lambda job: notified.append(job['id'])
    service.store.flush_job_notifications()
    assert sorted(notified) == sorted(projects)
    assert len(visits) == len(projects) and moved in visits
    service.store.flush_job_notifications()
    assert len(notified) == len(projects)


def test_scan_never_recreates_a_database_that_went_offline_after_discovery(tmp_path):
    service = Service(tmp_path)
    pid = service.create_project('Offline')['project']['id']
    migrate(service.store)
    database = service.store.project_directory(pid) / 'project.sqlite3'
    scan = service.store.scan_databases()
    assert next(scan)[0] is None  # Directory discovery runs before the workspace read.
    database.rename(tmp_path / 'offline.sqlite3')
    with pytest.raises(ChromaError) as unavailable:
        next(scan)
    assert unavailable.value.code == 'project_offline'
    assert not database.exists()


@pytest.mark.parametrize("partitioned", [False, True])
def test_active_job_cursor_survives_a_disappearing_first_page_row(tmp_path, partitioned):
    service = Service(tmp_path)
    project = service.create_project("Queue")["project"]["id"]
    if partitioned:
        migrate(service.store)
    ids = [f"job-{i:03}" for i in range(201)]
    with service.store.connect(project) as db:
        db.executemany(
            "INSERT INTO records VALUES ('job',?,?)",
            [(identity, json.dumps({
                "project_id": project, "id": identity, "kind": "frame", "status": "queued",
                "progress": 0.0, "scene_id": "scene",
            })) for identity in ids],
        )
    first = execute(service, "list_job_summaries", {"active_only": True})
    assert [item["id"] for item in first["items"]] == ids[:200]
    service.cancel_job(ids[0])
    last = execute(service, "list_job_summaries", {
        "active_only": True, "cursor": first["next_cursor"],
    })
    assert [item["id"] for item in last["items"]] == [ids[-1]]
    assert last["next_cursor"] is None


def test_partitioned_pages_preserve_order_across_databases_and_cursors(tmp_path):
    service = Service(tmp_path)
    migrate(service.store)
    first, second = sorted(service.create_project(name)["project"]["id"] for name in ("A", "B"))
    for project, identity, stamp in (
        (first, "c", "01"), (second, "d", "02"), (first, "b", "03"),
        (second, "a", "04"), (first, "e", "03"),
    ):
        job = dict(id=identity, project_id=project, status="completed", created_at=stamp)
        service.store.put("job", identity, job)
        service.store.put("artifact", identity, {**job, "job_id": identity})
    for read in (service.list_jobs, service.list_artifacts):
        page = read(offset=1, limit=3)
        assert page["total"] == 5
        assert [item["id"] for item in page["items"]] == ["e", "b", "d"]
        assert read(project_id=first, limit=1, offset=2)["items"][0]["id"] == "c"
        assert read(offset=5)["items"] == []
    head = service.list_job_summaries(limit=3)
    tail = service.list_job_summaries(cursor=head["next_cursor"])
    assert [job["id"] for job in head["items"] + tail["items"]] == ["b", "c", "e", "a", "d"]
    assert tail["next_cursor"] is None


def test_backup_verifies_selected_and_historical_subtitle_files(tmp_path):
    service = Service(tmp_path / 'workspace')
    migrate(service.store)
    pid = service.create_project('Subtitles')['project']['id']
    tracks = ProjectSubtitles.model_validate({'tracks': [{
        'language': 'en', 'fps': {'numerator': 30}, 'frames': 30,
        'cues': [{'start_frame': 0, 'end_frame': 30, 'en': 'Title'}],
    }]})
    saved = service.set_project_subtitles(pid, '0', tracks)
    newer = service.set_project_subtitles(pid, saved['revision_id'], tracks)
    files = [record['files'][0] for record in (saved, newer)]
    old = Path(files[0]['local_path'])
    old.write_text('edited')
    with pytest.raises(ChromaError) as changed:
        service.export_project_folder(pid, str(tmp_path / 'changed'))
    assert changed.value.code == 'subtitle_changed'
    assert not (tmp_path / 'changed').exists()
    for entry in files:
        Path(entry['local_path']).unlink()
    result = service.export_project_folder(pid, str(tmp_path / 'backup'))
    assert result['missing_paths'] == sorted(entry['relative_path'] for entry in files)


def test_backup_checks_actual_delivery_manifest_including_unlisted_frames(tmp_path):
    service = Service(tmp_path / 'workspace')
    migrate(service.store)
    pid = service.create_project('Bundle')['project']['id']
    project = service.store.project_directory(pid)
    target = project / '交付' / 'bundle'
    original = tmp_path / 'frame'
    original.write_bytes(b'frame')
    # Only representative frames become artifact rows. Every published frame is
    # still part of the backup contract, even after a project folder move.
    name = 'masters/00000001.exr'
    publish_bundle({name: original}, target, target.parent,
                   {'job_id': 'movie', 'snapshot_sha256': 'hash'}, lambda: None)
    service.store.put('job', 'movie', {
        'id': 'movie', 'project_id': pid, 'status': 'completed',
        'export_path': str(target), 'export_completed': True, 'snapshot_hash': 'hash',
    })
    service.archive_project(pid)
    folder = service.store.project_directory(pid)
    frame = folder / target.relative_to(project) / name
    assert service.export_project_folder(pid, str(tmp_path / 'complete'))['missing_paths'] == []
    frame.write_bytes(b'other')
    with pytest.raises(ChromaError) as changed:
        service.export_project_folder(pid, str(tmp_path / 'changed'))
    assert changed.value.code == 'archive_changed'
    frame.unlink()
    result = service.export_project_folder(pid, str(tmp_path / 'incomplete'))
    assert str(frame.relative_to(folder)) in result['missing_paths']
    manifest = frame.parent.parent / 'delivery.json'
    manifest.unlink()
    result = service.export_project_folder(pid, str(tmp_path / 'unverified'))
    assert str(manifest.relative_to(folder)) in result['missing_paths']


def test_job_updates_refresh_external_deliveries_and_preserve_manual_edits(tmp_path):
    service = Service(tmp_path / 'workspace')
    migrate(service.store)
    pid = service.create_project('External')['project']['id']
    location = Path('交付/外部交付位置.json')
    index = service.store.project_directory(pid) / location
    target = str(tmp_path / 'external')
    service.store.put('job', 'movie', {
        'id': 'movie', 'project_id': pid, 'status': 'queued', 'export_path': target,
    })
    assert not json.loads(index.read_text())[0]['completed']
    service.store.update('job', 'movie', lambda j: {**j, 'status': 'completed', 'export_completed': True})
    expected = [{'job_id': 'movie', 'path': target, 'completed': True}]
    assert json.loads(index.read_text()) == expected
    index.unlink()
    backup = tmp_path / 'backup'
    assert service.export_project_folder(pid, str(backup))['missing_paths'] == []
    assert json.loads((backup / location).read_text()) == expected
    index.write_text('manual edit')
    service.store.update('job', 'movie', lambda j: {**j, 'export_path': str(tmp_path / 'renamed')})
    preserved = tmp_path / 'preserved'
    result = service.export_project_folder(pid, str(preserved))
    assert result['conflicts'] == [str(location)]
    assert index.read_text() == (preserved / location).read_text() == 'manual edit'


def test_projection_conflicts_and_missing_files(tmp_path):
    service, pid, scene, _, asset, _, _ = fixture(tmp_path / 'workspace')
    service.store.file(asset['relative_path']).unlink()
    report = migrate(service.store)
    assert next(p for p in report['projects'] if p['project_id'] == pid)['missing_paths']
    folder = service.store.project_directory(pid)
    source = next((folder / '作品').glob('*/source.wgsl'))
    source.write_text('// manual edit')
    spec = service.scene(scene['record']['id'])[1].model_copy(update={'code': scene['scene']['code'] + '\n// server update'})
    service.update_scene(scene['record']['id'], spec, scene['revision_id'])
    result = service.sync_project_folder(pid)
    assert result['conflicts'] and source.read_text() == '// manual edit'
    assert json.loads((folder / 'project.json').read_text())['project_id'] == pid


def test_migration_refuses_active_and_rolls_back_before_activation(tmp_path, monkeypatch):
    service, pid, _, _, _, _, _ = fixture(tmp_path / 'workspace')
    service.store.put('job', 'busy', {'id': 'busy', 'project_id': pid, 'status': 'running'})
    with pytest.raises(ChromaError, match='进行中'):
        migrate(service.store)
    service.store.update('job', 'busy', lambda j: {**j, 'status': 'completed'})
    with service.store.connect() as db:
        before = db.execute('SELECT * FROM records').fetchall()
    def fail(*args):
        raise OSError('injected copy failure')
    monkeypatch.setattr('chromascript.project_storage.copy_verified', fail)
    with pytest.raises(OSError):
        migrate(service.store)
    assert not service.store.partitioned
    with service.store.connect() as db:
        assert set(db.execute('SELECT * FROM records')) == set(before)


def test_partitioned_auditions_clone_and_job_recovery(tmp_path):
    from chromascript.operations import execute
    service, pid, _, _, asset, _, other = fixture(tmp_path / 'workspace')
    migrate(service.store)
    round = execute(service, 'create_audition', {'project_id': pid, 'title': '测试方向', 'duration_seconds': 0.5, 'candidates': [{'asset_id': asset['id']}], 'idempotency_key': 'round'})
    assert service.get_audition(pid, round['id'])['id'] == round['id']
    playback = service.store.get('artifact', round['candidates'][0]['playback_artifact_id'])
    assert service.store.file(playback['relative_path']).is_relative_to(service.store.project_directory(pid))
    clone = service.clone_project(pid, '复制项目')['project']['id']
    assert service.store.project_directory(clone).is_dir()
    copied = service.get_project_audio(clone)['assets'][0]
    assert service.store.file(copied['relative_path']).is_relative_to(service.store.project_directory(clone))
    observed = []
    service.store.on_job_change = lambda j: observed.append(j['id'])
    job = {'id': 'local-job', 'project_id': pid, 'status': 'completed', 'created_at': '2026-01-01'}
    service.store.create_job('key', 'hash', job, {'settings': {}, 'project_id': pid})
    assert service.store.get('snapshot', 'local-job')['project_id'] == pid
    assert observed == ['local-job']
    assert service.store.create_job('key', 'hash', {'id': 'another-job', 'project_id': other}, {})['id'] == 'local-job'
    with pytest.raises(ChromaError, match='different'):
        service.store.create_job('key', 'different', {'id': 'other', 'project_id': other}, {})
    assert service.store.file('jobs/local-job/worker.log').is_relative_to(service.store.project_directory(pid))
    service.store.update('job', 'local-job', lambda j: {**j, 'status': 'failed'})
    assert observed == ['local-job', 'local-job']
    service.archive_project(pid)
    assert service.store.project_directory(pid).parent.name == '已归档'
    service.archive_project(pid, False)
    service.update_project(pid, name='改名项目')
    assert service.store.project_directory(pid).name.startswith('改名项目__')
    assert service.get_delivery_export_options(project_id=pid)['directory'].endswith('/交付')


def test_internal_delivery_relocation_and_index_rebuild(tmp_path):
    from chromascript.artifacts import artifact_path
    service, pid, _, _, asset, _, _ = fixture(tmp_path / 'workspace')
    migrate(service.store)
    folder = service.store.project_directory(pid)
    output = folder / '交付' / 'rendered'
    output.mkdir()
    (output / 'video.mov').write_bytes(b'verified fixture')
    service.store.put('job', 'finished', {'id': 'finished', 'project_id': pid, 'status': 'completed', 'export_completed': True, 'export_path': str(output)})
    artifact = {'id': 'video', 'job_id': 'finished', 'project_id': pid, 'storage': 'delivery', 'relative_path': 'video.mov'}
    service.store.put('artifact', 'video', artifact)
    service.archive_project(pid)
    assert artifact_path(service.store, artifact).read_bytes() == b'verified fixture'
    backup = tmp_path / 'backup'
    service.export_project_folder(pid, str(backup))
    fresh = tmp_path / 'restored-workspace'
    (fresh / '项目').mkdir(parents=True)
    shutil.copytree(backup, fresh / '项目' / 'restored')
    restored = Service(fresh)
    assert restored.store.partitioned
    assert artifact_path(restored.store, restored.store.get('artifact', 'video')).read_bytes() == b'verified fixture'
    assert file_hash(restored.store.file(asset['relative_path'])) == asset['sha256']


def test_failed_folder_rename_preserves_metadata(tmp_path):
    from chromascript.project_storage import label
    service, pid, _, _, _, _, _ = fixture(tmp_path / 'workspace')
    migrate(service.store)
    before = service.store.get('project', pid)
    original = service.store.project_directory(pid)
    collision = original.parent / label('collision', pid)
    collision.mkdir()
    with pytest.raises(ChromaError, match='已存在'):
        service.update_project(pid, name='collision')
    assert service.store.get('project', pid) == before
    assert service.store.project_directory(pid) == original
    with sqlite3.connect(original / 'project.sqlite3') as db:
        db.execute("CREATE TRIGGER reject_rename BEFORE UPDATE ON records WHEN NEW.kind='project' BEGIN SELECT RAISE(ABORT,'injected'); END")
    with pytest.raises(sqlite3.IntegrityError):
        service.update_project(pid, name='must rollback')
    assert service.store.get('project', pid) == before
    assert service.store.project_directory(pid) == original


def test_sampling_ownership_retry_busy_and_portable_restore(tmp_path, monkeypatch):
    from chromascript.motion import MotionOutput, MotionSpec
    from chromascript.motion_sampling import close_samples

    service = Service(tmp_path / 'workspace')
    pid = service.create_project('Sampling')['project']['id']
    other = service.create_project('Other')['project']['id']
    spec = MotionSpec.model_validate(service.create_motion_scene(pid)['scene'])
    output = MotionOutput(master_bit_depth=16)
    destination = str(tmp_path / 'delivery')
    monkeypatch.setattr('chromascript.motion_sampling.content_identity', lambda *_: 'sampling-test')

    def blocked(store, identity, task):
        # Exercise real task registration/leases without starting a renderer.
        task.cancelled.wait(10)
        store.update('motion_estimate', identity, lambda r: {**r, 'status': 'cancelled'})

    monkeypatch.setattr('chromascript.motion_sampling._run_sample', blocked)
    try:
        legacy = service.start_motion_render_estimate(pid, spec, output, destination, 'legacy')['estimate']['id']
        close_samples(service.store)
        migrate(service.store)
        assert service.start_motion_render_estimate(pid, spec, output, destination, 'legacy')['estimate']['id'] == legacy
        second_service = Service(service.store.root)
        current = service.start_motion_render_estimate(pid, spec, output, destination, 'new')['estimate']['id']
        assert second_service.start_motion_render_estimate(pid, spec, output, destination, 'new')['estimate']['id'] == current
        with pytest.raises(ChromaError) as conflict:
            second_service.start_motion_render_estimate(other, spec, output, destination, 'new')
        assert conflict.value.code == 'idempotency_conflict'
        with pytest.raises(ChromaError) as busy:
            second_service.start_motion_render_estimate(other, spec, output, destination, 'another')
        assert busy.value.code == 'estimate_busy'
        with pytest.raises(ChromaError) as moving:
            service.update_project(pid, name='Cannot move active sample')
        assert moving.value.code == 'project_busy'
        with pytest.raises(ChromaError) as exporting:
            service.export_project_folder(pid, str(tmp_path / 'busy-backup'))
        assert exporting.value.code == 'project_busy'
    finally:
        close_samples(service.store)
    with service.store.connect() as db:
        assert db.execute("SELECT count(*) FROM records WHERE kind='motion_estimate'").fetchone()[0] == 0
    restored_root = tmp_path / 'restored'
    backup = restored_root / '项目' / 'Sampling'
    service.export_project_folder(pid, str(backup))
    restored = Service(restored_root)
    assert restored.store.get('motion_estimate', current)['status'] == 'cancelled'
    assert restored.start_motion_render_estimate(pid, spec, output, destination, 'new')['estimate']['id'] == current
