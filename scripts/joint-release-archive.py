import re
import shutil
import stat
import sys
from pathlib import Path
from zipfile import ZipFile


def extract(mode, source, destination):
    with ZipFile(source) as archive:
        entries = archive.infolist()
        names = [entry.filename for entry in entries]
        if mode == 'android':
            apks = [name for name in names if re.fullmatch(r'[\w.-]{1,251}\.apk', name, re.ASCII)]
            if len(apks) != 1:
                raise ValueError('Expected one paired APK')
            expected = ['android-build.json', 'mobile-release-android.json', *apks]
        elif mode == 'receipt':
            expected = [
                'desktop-release-receipt.json', 'mobile-release-receipt.json', 'joint-release-receipt.json',
                'evidence/previous.json', 'evidence/comparison.json', 'evidence/mobile-release-android.json',
                *(f'evidence/upgrade-{platform}-{arch}.json' for platform in ('windows', 'macos', 'linux')
                  for arch in ('x64', 'arm64')),
            ]
        else:
            raise ValueError('Expected android or receipt')
        if sorted(names) != sorted(expected):
            raise ValueError('Unexpected, duplicate or missing joint release files')
        for entry in entries:
            limit = 2 ** 31 if entry.filename.endswith('.apk') else 8 * 1024 * 1024
            if (entry.orig_filename != entry.filename or stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG)
                    or not 0 < entry.file_size <= limit):
                raise ValueError('Invalid joint release file')
        destination.mkdir()
        if mode == 'receipt':
            (destination / 'evidence').mkdir()
        for entry in entries:
            with archive.open(entry) as contents, (destination / entry.filename).open('xb') as output:
                shutil.copyfileobj(contents, output)


if __name__ == '__main__':
    extract(sys.argv[1], sys.argv[2], Path(sys.argv[3]))
