"""Select Microsoft's unattended UEFI DVD loader on a verified Windows setup ISO."""
import io
import sys

from pycdlib import PyCdlib


def select_unattended_loader(media):
    image = PyCdlib()
    image.open_fp(media)
    loaders = []
    try:
        entries = [
            entry
            for section in image.eltorito_boot_catalog.sections
            if section.platform_id == 0xEF  # El Torito EFI platform
            for entry in section.section_entries
        ]
        if len(entries) != 1:
            raise ValueError("Expected a single EFI boot entry on the installer")
        offset = entries[0].load_rba * image.logical_block_size
        for name in ("efisys.bin", "efisys_noprompt.bin"):
            out = io.BytesIO()
            image.get_file_from_iso_fp(out, udf_path=f"/efi/microsoft/boot/{name}")
            loaders.append(out.getvalue())
    finally:
        image.close()

    prompt, unattended = loaders
    media.seek(offset)
    if not prompt or len(prompt) != len(unattended) or media.read(len(prompt)) != prompt:
        raise ValueError("Boot catalog and bundled Windows EFI images do not match")
    media.seek(offset)
    media.write(unattended)


if __name__ == "__main__":
    with open(sys.argv[1], "r+b") as media:
        select_unattended_loader(media)
