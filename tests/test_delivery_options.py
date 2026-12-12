"""Linked selections and immutable direct deliveries share one capability contract."""

from pathlib import Path

import numpy as np
import pytest

from chromascript.delivery import configured_output, delivery_options
from chromascript.encoding import check_probe, encode
from chromascript.errors import ChromaError
from chromascript.models import (
    OUTPUT_ENCODINGS,
    ColorPipeline,
    DeliveryConfiguration,
    RenderSettings,
)
from chromascript.operations import execute
from chromascript.service import Service


def change(config, field, value):
    return DeliveryConfiguration.model_validate(
        delivery_options(config.model_copy(update={field: value}), field)["configuration"]
    )


def test_new_project_default_delivery_uses_exact_srgb_video(tmp_path):
    service = Service(tmp_path)
    project = service.create_project("default delivery")["project"]["id"]
    assert service.get_project(project)["color_pipeline"]["output"] == "sRGB"
    scene = service.create_scene(project)
    args = {
        "scene_id": scene["record"]["id"],
        "settings": RenderSettings(width=32, height=32, frames=1).model_dump(),
        "idempotency_key": "default",
    }
    # Exercise the shared transport registry and inspect the frozen output, not its name.
    job = execute(service, "submit_default_delivery", args)["job"]
    assert execute(service, "submit_default_delivery", args)["job"]["id"] == job["id"]
    output = service.store.get("snapshot", job["id"])["outputs"][0]
    assert (output["codec"], output["profile"], output["color"]["output"]) == (
        "prores_ks",
        "3",
        "sRGB",
    )
    assert service.preset("prores-3").color.output == "Rec.709"
    service.set_color_pipeline(project, ColorPipeline(output="Rec.709"))
    with pytest.raises(ChromaError) as error:
        execute(service, "submit_default_delivery", {**args, "idempotency_key": "legacy"})
    assert error.value.code == "video_color_tags"


@pytest.mark.gpu
def test_every_project_transform_has_an_exact_default_or_explicit_error(tmp_path):
    service = Service(tmp_path)
    project = service.create_project("default color")["project"]["id"]
    scene = service.create_scene(project)["record"]["id"]
    settings = RenderSettings(width=32, height=32, frames=1)
    for output in OUTPUT_ENCODINGS:
        service.set_color_pipeline(project, ColorPipeline(output=output))
        if output in {"Rec.709", "Rec.709-Gamma2.6", "P3-Gamma2.4", "P3-Gamma2.6"}:
            with pytest.raises(ChromaError) as error:
                service.submit_default_delivery(scene, settings, output)
            assert error.value.code == "video_color_tags"
            continue
        job = service.submit_default_delivery(scene, settings, output)["job"]
        preset = service.store.get("snapshot", job["id"])["outputs"][0]
        assert preset["color"]["output"] == output
        if output == "ACEScct":
            assert (preset["container"], preset["bit_depth"], preset["alpha"]) == ("exr", 16, True)
        if output == "P3-PQ":
            assert (preset["codec"], preset["profile"]) == ("libx265", "main10")


def test_clone_retains_implicit_legacy_pipeline(tmp_path):
    service = Service(tmp_path)
    project = service.create_project("legacy")["project"]["id"]
    # Older projects have no persisted pipeline; cloning must not reinterpret their pixels.
    with service.store.connect() as db:
        db.execute("DELETE FROM records WHERE kind='pipeline' AND id=?", (project,))
    assert service.get_project(project)["color_pipeline"]["output"] == "Rec.709"
    assert service.clone_project(project, "copy")["color_pipeline"]["output"] == "Rec.709"


def test_container_codec_and_alpha_linkage():
    config = change(DeliveryConfiguration(), "container", "mov")
    config = change(config, "codec", "prores")
    assert (config.profile, config.bit_depth, config.sampling) == ("hq", 10, "422")
    config = change(config, "alpha_mode", "straight")
    assert (config.profile, config.sampling, config.alpha_mode) == ("4444", "444", "straight")
    config = change(config, "profile", "proxy")
    assert config.alpha_mode == "none" and config.sampling == "422"
    config = change(config, "container", "mp4")
    assert config.codec == "h264" and config.alpha_mode == "none"
    choices = delivery_options(config)["options"]
    assert {v["value"] for v in choices["codec"]} == {"h264", "hevc"}
    assert [v["value"] for v in choices["alpha_mode"]] == ["none"]


def test_hdr_depth_and_profile_update_in_both_directions():
    config = change(DeliveryConfiguration(), "codec", "hevc")
    config = change(config, "color_output", "PQ")
    assert (config.profile, config.bit_depth, config.color_output) == ("main10", 10, "PQ")
    config = change(config, "bit_depth", 8)
    assert (config.profile, config.color_output) == ("main", "sRGB")
    config = change(config, "bit_depth", 10)
    assert config.profile == "main10"


def test_separate_gamut_gamma_choices_and_legacy_mapping():
    # Gamut selection promotes HDR precision; changing gamma keeps the same gamut.
    config = change(DeliveryConfiguration(), "codec", "hevc")
    config = change(config, "color_space", "Rec.2020")
    assert (config.bit_depth, config.gamma, config.color_output) == (10, "st2084", "PQ")
    choices = delivery_options(config)["options"]
    assert [v["value"] for v in choices["gamma"]] == ["st2084", "hlg"]
    config = change(config, "gamma", "hlg")
    assert config.color_space == "Rec.2020" and configured_output(config).color.output == "HLG"
    config = change(config, "color_space", "Rec.709")
    assert config.gamma == "srgb"  # Exact native transfer tags are required for video.
    config = change(config, "gamma", "srgb")
    assert config.color_space == "Rec.709" and configured_output(config).color.output == "sRGB"
    config = change(config, "container", "exr")
    assert (config.color_space, config.gamma) == ("ACEScg", "linear")
    assert [v["value"] for v in delivery_options(config)["options"]["gamma"]] == ["linear"]
    config = change(config, "color_space", "ACES2065-1")
    assert configured_output(config).color.output == "ACES2065-1"
    for output, pair in [
        ("PQ", ("Rec.2020", "st2084")),
        ("HLG", ("Rec.2020", "hlg")),
        ("Rec.709", ("Rec.709", "gamma2.4")),
        ("sRGB", ("Rec.709", "srgb")),
    ]:
        legacy = DeliveryConfiguration(color_output=output)
        assert (legacy.color_space, legacy.gamma) == pair


def test_split_fields_work_without_alias_and_reject_conflicting_submission():
    from pydantic import ValidationError

    config = DeliveryConfiguration(gamma="srgb")
    assert config.color_output == "sRGB"
    assert configured_output(config).color.output == "sRGB"
    conflict = config.model_copy(update={"gamma": "hlg"})
    with pytest.raises(ChromaError, match="不兼容"):
        configured_output(conflict)
    with pytest.raises(ValidationError):
        DeliveryConfiguration(gamma="arbitrary-gamma")
    # New requests cannot silently contradict the compatibility alias.
    with pytest.raises(ChromaError, match="不兼容"):
        configured_output(DeliveryConfiguration(color_output="Rec.709", gamma="srgb"))


def test_image_storage_and_alpha_choices():
    config = change(DeliveryConfiguration(), "container", "exr")
    assert (
        config.codec,
        config.color_output,
        config.bit_depth,
        config.compression,
        config.data_range,
    ) == ("exr", "ACEScg", 16, "zip", "auto")
    assert configured_output(config).data_range == "full"
    config = change(config, "bit_depth", 32)
    config = change(config, "compression", "piz")
    assert configured_output(config).bit_depth == 32
    config = change(config, "alpha_mode", "premultiplied")
    config = change(config, "container", "png")
    assert config.bit_depth == 16 and config.alpha_mode == "straight"
    assert "premultiplied" not in [
        x["value"] for x in delivery_options(config)["options"]["alpha_mode"]
    ]
    config = change(config, "container", "dpx")
    assert config.bit_depth == 16 and config.alpha_mode == "none"


def test_mxf_rates_quality_and_strict_submission():
    config = change(DeliveryConfiguration(), "container", "mxf")
    assert config.codec == "dnxhr" and config.quality_mode == "fixed" and config.crf is None
    rates = delivery_options(config)["frame_rates"]
    assert {r["numerator"] / r["denominator"] for r in rates}.isdisjoint({120, 100, 48})
    bad = DeliveryConfiguration(container="mp4", codec="prores")
    with pytest.raises(ChromaError, match="不兼容"):
        configured_output(bad)
    config = change(DeliveryConfiguration(), "quality_mode", "bitrate")
    assert config.bitrate_kbps == 20000 and config.crf is None
    assert configured_output(config).bitrate_kbps == 20000


def test_configured_submission_never_requires_saved_presets(tmp_path: Path):
    service = Service(tmp_path / "workspace")
    project = service.create_project("direct")["project"]
    scene = service.create_scene(project["id"], template_id="gradient")
    config = change(DeliveryConfiguration(), "container", "exr")
    settings = RenderSettings(width=32, height=32, frames=2)
    args = dict(
        scene_id=scene["record"]["id"],
        settings=settings,
        configurations=[config],
        idempotency_key="direct",
        revision_id=scene["revision_id"],
    )
    first = service.submit_configured_delivery(**args)["job"]
    assert service.submit_configured_delivery(**args)["job"]["id"] == first["id"]
    assert service.store.list("preset") == []
    output = first["outputs"][0]
    assert output["container"] == "exr" and output["bit_depth"] == 16 and not output["builtin"]
    assert config.data_range == "auto" and output["data_range"] == "full"
    assert service.store.get("snapshot", first["id"])["outputs"][0] == output
    assert (
        service.estimate_delivery(settings, [config])["image_outputs_upper_bound_bytes"]
        == 32 * 32 * 2 * 3 * 2
    )
    with pytest.raises(ChromaError, match="重复"):
        service.submit_configured_delivery(
            **{**args, "configurations": [config, config], "idempotency_key": "duplicate"}
        )
    # Explicit Full and Auto must not create two copies of the same EXR output.
    explicit = config.model_copy(update={"data_range": "full"})
    assert configured_output(config).id == configured_output(explicit).id
    with pytest.raises(ChromaError, match="重复"):
        service.submit_configured_delivery(
            **{**args, "configurations": [config, explicit], "idempotency_key": "duplicate-auto"}
        )
    mxf = change(DeliveryConfiguration(), "container", "mxf")
    with pytest.raises(ChromaError, match="timebase|broadcast"):
        service.validate_delivery_configuration(
            mxf, RenderSettings(width=320, height=180, frames=2, fps={"numerator": 120})
        )


def test_unsupported_historical_exr_preset_stays_readable_but_cannot_render(tmp_path: Path):
    from pydantic import ValidationError

    from chromascript.models import DeliveryPreset

    service = Service(tmp_path / "workspace")
    stored = DeliveryPreset(
        id="historical-exr",
        name="historical",
        family="test",
        container="exr",
        codec="exr",
        bit_depth=32,
        color={"output": "ACEScg"},
        builtin=False,
    ).model_dump()
    # Seed the exact unchecked record that an older version could persist.
    stored["color"]["output"] = "P3-Gamma2.2"
    service.store.put("preset", stored["id"], stored)
    catalog = service.list_delivery_presets()["presets"]
    historical = next(preset for preset in catalog if preset["id"] == stored["id"])
    assert historical["availability"] == "unavailable"
    assert "EXR delivery requires" in historical["validation_error"]
    assert any(preset["availability"] == "experimental" for preset in catalog)
    assert service.get_delivery_preset(stored["id"])["preset"] == stored
    assert service.export_delivery_preset(stored["id"])["json"] == stored
    assert service.store.get("preset", stored["id"]) == stored
    settings = RenderSettings(width=32, height=32, frames=1)
    with pytest.raises(ValidationError, match="EXR delivery requires"):
        service.validate_delivery(stored["id"], settings)
    project = service.create_project("historical preset")["project"]
    scene = service.create_scene(project["id"], template_id="gradient")
    with pytest.raises(ValidationError, match="EXR delivery requires"):
        service.submit_delivery(scene["record"]["id"], settings, [stored["id"]], "invalid-old")
    assert service.store.list("job") == []


@pytest.mark.integration
@pytest.mark.parametrize(
    "container,codec,field,value",
    [
        ("mp4", "h264", "bit_depth", 10),
        ("mov", "prores", "alpha_mode", "straight"),
        ("mxf", "dnxhr", "profile", "hqx"),
        ("mkv", "ffv1", "bit_depth", 8),
    ],
)
def test_direct_configuration_encodes_actual_native_combination(
    tmp_path, container, codec, field, value
):
    config = change(DeliveryConfiguration(), "container", container)
    config = change(config, "codec", codec)
    config = change(config, field, value)
    output = configured_output(config)
    settings = RenderSettings(width=320, height=180, frames=2)
    pixels = np.ones((180, 320, 4), dtype=np.float32) * 0.5
    pixels[..., 3] = 0.5 if output.alpha else 1
    info = encode(
        output, settings, tmp_path / ("direct." + container), iter([pixels, pixels]), lambda n: None
    )
    result = check_probe(info, output, settings)
    assert result["passed"], result["issues"]


def test_native_unavailable_format_is_not_silently_replaced(monkeypatch):
    monkeypatch.setattr("chromascript.delivery.available_encoders", lambda: set())
    assert delivery_options()["configuration"]["container"] == "exr"
    with pytest.raises(ChromaError, match="没有可用编码器"):
        delivery_options(DeliveryConfiguration())


@pytest.mark.gpu
@pytest.mark.integration
def test_worker_exports_verified_native_image_color_headers_and_sidecars(tmp_path):
    import json

    from chromascript.worker import run

    service = Service(tmp_path / "workspace")
    project = service.create_project("color metadata")["project"]
    scene = service.create_scene(project["id"], template_id="shapes")
    configs = [
        change(DeliveryConfiguration(), "container", container)
        for container in ("exr", "png", "tiff", "dpx")
    ]
    settings = RenderSettings(width=32, height=32, frames=2)
    job = service.submit_configured_delivery(
        scene_id=scene["record"]["id"],
        settings=settings,
        configurations=configs,
        idempotency_key="native-color-headers",
    )["job"]
    # Run the actual worker path, including JSON evidence and export copying.
    run(service.store.root, job["id"])
    result = service.get_job(job["id"])
    assert result["job"]["status"] == "completed", result["job"].get("error")
    report = service.validate_delivery_output(job["id"])
    assert report["passed"] and len(report["outputs"]) == 4
    assert all(
        output["color_signaling"] == "image header and sequence sidecar"
        for output in report["outputs"]
    )
    for index, sequence in enumerate(
        a for a in result["artifacts"] if a["kind"] == "image-sequence"
    ):
        destination = service.store.root / "exports" / str(index)
        service.export_artifact(sequence["id"], str(destination))
        manifest = json.loads((destination / "sequence.json").read_text())
        preset = next(p for p in job["outputs"] if p["id"] == sequence["metadata"]["preset_id"])
        encoding = manifest["color_encoding"]
        assert encoding["output_transform"] == preset["color"]["output"]
        assert encoding["resolve_import_verified"] is False
        assert len(list(destination.glob("*." + preset["container"]))) == 2


def test_cli_direct_fields_and_explicit_conflicts(tmp_path, monkeypatch):
    from typer.testing import CliRunner

    from chromascript.cli import app
    from chromascript.operations import execute

    service = Service(tmp_path / "workspace")
    project = service.create_project("cli")["project"]
    scene = service.create_scene(project["id"], template_id="gradient")
    monkeypatch.setattr(
        "chromascript.cli.call", lambda root, name, args: execute(service, name, args)
    )
    runner = CliRunner()
    common = [
        "--workspace",
        str(service.store.root),
        "render",
        scene["record"]["id"],
        "--width",
        "320",
        "--height",
        "180",
        "--frames",
        "2",
    ]
    result = runner.invoke(
        app, [*common, "--container", "exr", "--bit-depth", "32", "--compression", "piz"]
    )
    assert result.exit_code == 0, result.output
    output = service.store.list("job")[0]["outputs"][0]
    assert (
        output["container"] == "exr"
        and output["bit_depth"] == 32
        and output["compression"] == "piz"
    )
    result = runner.invoke(app, [*common, "--codec", "hevc", "--color-output", "PQ"])
    assert result.exit_code == 0, result.output
    output = service.store.list("job")[0]["outputs"][0]
    assert output["codec"] == "libx265" and output["bit_depth"] == 10
    result = runner.invoke(
        app, [*common, "--codec", "hevc", "--color-space", "Rec.2020", "--gamma", "hlg"]
    )
    assert result.exit_code == 0, result.output
    assert service.store.list("job")[0]["outputs"][0]["color"]["output"] == "HLG"
    # Quality and range flags must not pin the implicit 8-bit HEVC profile.
    for flags, color, quality, value in [
        (["--gamma", "hlg", "--crf", "22"], "HLG", "crf", 22),
        (["--color-output", "PQ", "--bitrate-kbps", "10000"], "PQ", "bitrate_kbps", 10000),
        (["--color-output", "HLG", "--data-range", "limited"], "HLG", "data_range", "limited"),
    ]:
        result = runner.invoke(app, [*common, "--codec", "hevc", *flags])
        assert result.exit_code == 0, result.output
        output = service.store.list("job")[0]["outputs"][0]
        assert (output["profile"], output["bit_depth"], output["color"]["output"]) == (
            "main10", 10, color
        )
        assert output[quality] == value
    result = runner.invoke(app, [*common, "--gamma", "srgb"])
    assert result.exit_code == 0, result.output
    assert service.store.list("job")[0]["outputs"][0]["color"]["output"] == "sRGB"
    result = runner.invoke(app, [*common, "--color-output", "PQ", "--gamma", "hlg"])
    assert result.exit_code == 1 and "混用" in result.output
    before = len(service.store.list("job"))
    result = runner.invoke(app, [*common, "--gamma", "invalid-gamma"])
    assert result.exit_code == 1 and '"error"' in result.output
    assert len(service.store.list("job")) == before
    result = runner.invoke(
        app,
        [
            *common,
            "--container",
            "mov",
            "--codec",
            "prores",
            "--profile",
            "proxy",
            "--alpha-mode",
            "straight",
        ],
    )
    assert result.exit_code == 1 and "互不兼容" in result.output
    assert len(service.store.list("job")) == before


@pytest.mark.parametrize(
    "output,peak,dynamic_range",
    [
        ("ACEScg", None, "scene-linear"),
        ("ACES2065-1", None, "scene-linear"),
        ("Rec.709", 100, "SDR"),
        ("sRGB", 100, "SDR"),
        ("PQ", 1000, "HDR"),
        ("HLG", 1000, "HDR"),
    ],
)
def test_standard_color_description_separates_transfer_and_target(output, peak, dynamic_range):
    from chromascript.color import GAMMA_LABELS, output_metadata

    config = DeliveryConfiguration(color_output=output)
    if output in {"PQ", "HLG"}:
        config = config.model_copy(update={"codec": "hevc"})
    elif output in {"ACEScg", "ACES2065-1"}:
        config = config.model_copy(update={"container": "exr"})
    elif output == "Rec.709":
        # DPX has a native numeric gamma field; NCLC video has no Gamma 2.4 code.
        config = config.model_copy(update={"container": "dpx"})
    result = delivery_options(config, "color_output")
    description = result["color_encoding"]
    assert description == output_metadata(output)
    assert description["target_display_peak_nits"] == peak
    assert description["dynamic_range"] == dynamic_range
    assert description["target_display_peak_editable"] is False
    assert description["white_point"] == ("D60" if peak is None else "D65")
    assert all("nit" not in option["label"] for option in result["options"]["gamma"])
    assert all("nit" not in label for label in GAMMA_LABELS.values())
    assert (
        description["output_view"] is None
        if peak is None
        else str(peak) in description["output_view"]
    )
