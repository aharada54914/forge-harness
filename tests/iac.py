"""Offline controls using standalone Bicep and OpenTofu executables."""
import json
from pathlib import Path
import subprocess
import sys
import tempfile


def run(work, *args, failure=None):
    result = subprocess.run(args, cwd=work, capture_output=True, text=True)
    output = result.stdout + result.stderr
    if result.returncode != (1 if failure else 0) or (failure and failure not in output):
        raise RuntimeError(f"{args} returned {result.returncode}\n{output}")
    print(args[1], result.returncode, failure or "success")
    return result.stdout


def check_bicep(work, bicep):
    source = work / "main.bicep"
    source.write_text("param label string = 'demo'\noutput result string = label\n")
    stdout = run(work, bicep, "build", "--no-restore", "--stdout", source.name)
    if (work / "main.json").exists():
        raise ValueError("--stdout wrote to the workspace")
    run(work, bicep, "build", "--no-restore", source.name)
    template = json.loads((work / "main.json").read_text(encoding="utf-8-sig"))
    if json.loads(stdout.lstrip("\ufeff")) != template:
        raise ValueError("Bicep stdout differs from the file output")
    if template["outputs"]["result"]["value"] != "[parameters('label')]":
        raise ValueError("ARM output no longer references the input")
    source.write_text("output result int = 'bad'\n")
    run(work, bicep, "build", "--no-restore", source.name, failure="BCP033")


def check_tofu(work, tofu):
    source = work / "main.tf"
    source.write_text('output "sum" { value = 2 + 2 }\n')
    run(work, tofu, "init", "-backend=false", "-input=false")
    run(work, tofu, "validate")
    for expected in (4, 5):
        (work / "sum.tftest.hcl").write_text('''run "addition" {
  command = plan
  assert {
    condition = output.sum == %d
    error_message = "unexpected sum"
  }
}
''' % expected)
        run(work, tofu, "test", "-no-color", failure="unexpected sum" if expected == 5 else None)
    source.write_text('output "sum" { value = var.missing }\n')
    run(work, tofu, "validate", "-no-color", failure="undeclared input variable")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        check_bicep(Path(directory), Path(sys.argv[1]).resolve())
        check_tofu(Path(directory), Path(sys.argv[2]).resolve())
