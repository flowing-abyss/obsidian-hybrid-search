"""Small, local examples. No external corpora, optional packages or network."""

import gzip
import hashlib
import json
import tempfile
import unittest
import zipfile
from pathlib import Path

from prepare import check_prefixes, fetch_input, check_vault, verify_input, write_vault
from corpora import (
    Vault,
    miracl_split,
    mldr,
    mldr_query,
    parallel,
    query,
    qrels,
    sample_ids,
    scifact,
)


class CorpusTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)

    def test_source_corruption(self):
        spec = {
            "bytes": 3,
            "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        }
        path = self.root / "source"
        path.write_bytes(b"abc")
        verify_input(path, spec)
        path.write_bytes(b"abd")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            verify_input(path, spec)

    def test_download_and_offline_cache(self):
        origin = self.root / "source"
        path = self.root / "cache/raw/input"
        spec = {
            "bytes": 3,
            "url": origin.as_uri(),
            "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        }
        origin.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            fetch_input(path, spec, offline=False)
        self.assertFalse(path.exists())
        origin.write_bytes(b"abc")
        with self.assertRaisesRegex(ValueError, "missing"):
            fetch_input(path, spec, offline=True)
        self.assertEqual(fetch_input(path, spec, offline=False), 3)
        origin.unlink()
        self.assertEqual(fetch_input(path, spec, offline=False), 0)
        self.assertEqual(fetch_input(path, spec, offline=True), 0)
        path.write_bytes(b"bad")
        with self.assertRaisesRegex(ValueError, "SHA-256"):
            fetch_input(path, spec, offline=False)

    def test_round_trip(self):
        docs = {("en", key): ('Ä "案"', "\ufeffЁ\r\n\r猫\n\n") for key in ["007", "7"]}
        work = [query("en", 3, "Which?", {"007": 1, "7": 2, "absent": 0})]
        vault = Vault(docs, work, [])
        digest = write_vault(self.root, "scifact", {}, vault)
        meta = check_vault(self.root, digest)
        self.assertEqual(meta["stats"]["duplicateBodies"], 1)
        file = (
            self.root
            / "dataset/d-c83783cb21dd5384944d11c45314ddb8d44c08c7c0b7bbc15c6be546fa8a9561.md"
        )
        self.assertEqual(file.read_bytes().decode(), '---\ntitle: "Ä \\"案\\""\n---\nЁ\n\n猫\n')
        rows = json.loads((self.root / "golden-set.json").read_bytes())
        self.assertEqual(rows[0]["id"], "3")
        self.assertEqual(
            rows[0]["judgments"],
            [{"id": "007", "grade": 1}, {"id": "7", "grade": 2}, {"id": "absent", "grade": 0}],
        )
        self.assertEqual(len(list(file.parent.iterdir())), 2)
        (file.parent / ".obsidian-hybrid-search.db-wal").touch()
        check_vault(self.root, digest)
        extra = file.parent / ".obsidian-hybrid-search.db.extra.md"
        extra.touch()
        with self.assertRaises(ValueError):
            check_vault(self.root, digest)
        extra.unlink()
        file.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            check_vault(self.root, digest)

    def test_control_integrity(self):
        docs = {("en", "1"): ("", "body")}
        control = [query("en", "1", "?", {"1": 1})]
        digest = write_vault(self.root, "scifact", {}, Vault(docs, [], control))
        self.assertEqual(json.loads((self.root / "golden-set.json").read_bytes()), [])
        (self.root / "control.json").write_bytes(b"[]")
        with self.assertRaisesRegex(ValueError, "control.json"):
            check_vault(self.root, digest)

    def test_miracl_split(self):
        # The independently hashed order is 2, 4, 3, 5.
        texts = {"5": "other", "3": "same article", "2": " é  問 ", "4": "e\u0301\t問"}
        labels = {"2": {"7#0": 1, "8#0": 1}, "4": {"4#0": 1}, "3": {"8#5": 1}, "5": {"5#0": 1}}
        work, control, stats = miracl_split("ru", texts, labels, 1, 1)
        self.assertEqual(work[0]["text"], " é  問 ")
        self.assertEqual(control[0]["id"], "5")
        self.assertEqual(stats["duplicateQuestions"], 1)
        self.assertEqual(stats["excludedControl"], 1)
        shuffled = dict(reversed(labels.items()))
        self.assertEqual(miracl_split("ru", texts, shuffled, 1, 1), (work, control, stats))

    def test_mandatory_and_nested_samples(self):
        ids = {"a", "b", "c", "d", "e"}
        mandatory = {"a", "e"}
        small = sample_ids(ids, mandatory, 3, "miracl-fill", "en")
        full = sample_ids(ids, mandatory, 5, "miracl-fill", "en")
        self.assertTrue(mandatory.issubset(small))
        self.assertEqual(full[:3], small)
        for size in (1, 6):
            with self.assertRaises(ValueError):
                sample_ids(ids, mandatory, size, "miracl-fill", "en")

    def test_miracl_prefix_lock(self):
        # The sizes matter, the placeholder IDs here never leave this temporary directory.
        paths = list(range(50000))
        lower = hashlib.sha256((json.dumps(paths[:20000]) + "\n").encode()).hexdigest()
        outputs = {"miracl": {"documents.json": lower}}
        mapping = self.root / "documents.json"
        mapping.write_bytes(json.dumps(paths).encode())
        check_prefixes(self.root, outputs, 50000)
        paths.reverse()
        mapping.write_bytes(json.dumps(paths).encode())
        with self.assertRaisesRegex(ValueError, "extend"):
            check_prefixes(self.root, outputs, 50000)

    def test_xquad_pairing(self):
        def paragraph(text, ids):
            return {
                "title": "ignore",
                "context": text,
                "qas": [{"id": i, "question": text + "?", "answers": ["ignore"]} for i in ids],
            }

        en = [paragraph("A", "12"), paragraph("B", "34")]
        ru = [paragraph("Б", "43"), paragraph("А", "21")]
        vaults = parallel({"en": en, "ru": ru})
        vault = vaults["xquad-en"]
        self.assertEqual(vault.docs, {("en", "1"): ("", "A"), ("en", "3"): ("", "B")})
        self.assertEqual(
            vault.work[2], dict(id="2", lang="ru", text="А?", judgments=[dict(id="1", grade=1)])
        )
        with self.assertRaises(ValueError):
            parallel({"en": en, "ru": [paragraph("А", "13"), paragraph("Б", "24")]})

    def test_scifact_source(self):
        def rows(n):
            return "".join(
                json.dumps(dict(_id=i, title="journal", text=str(i))) + "\n" for i in range(n)
            )

        def judgments(start, count):
            return "query-id\tcorpus-id\tscore\r\n" + "".join(
                f"{i}\t{i}\t1\r\n" for i in range(start, start + count)
            )

        with zipfile.ZipFile(self.root / "scifact.zip", "w") as data:
            data.writestr("scifact/corpus.jsonl", rows(5183))
            data.writestr("scifact/queries.jsonl", rows(410))
            data.writestr("scifact/qrels/train.tsv", judgments(0, 110))
            data.writestr("scifact/qrels/test.tsv", judgments(110, 300))
        vault = scifact(self.root, False)
        self.assertEqual(len(vault.work), 100)
        self.assertEqual(len(vault.control), 300)
        self.assertEqual(vault.docs["en", "9"], ("journal", "9"))
        self.assertEqual(vault, scifact(self.root, True))

    def test_mldr_source(self):
        def write(name, rows):
            with gzip.open(self.root / f"mldr-v1.0-ru_{name}.jsonl.gz", "wb") as stream:
                for row in rows:
                    stream.write((json.dumps(row) + "\n").encode())

        def prompts(start):
            return (
                dict(
                    query_id=i,
                    query="word",
                    positive_passages=[dict(docid=i)],
                    negative_passages=[],
                )
                for i in range(start, start + 200)
            )

        write("dev", prompts(0))
        write("test", prompts(200))
        write("corpus", (dict(docid=i, text="A\nB") for i in range(1100)))
        vault = mldr(self.root, False)
        self.assertEqual(len(vault.work), 100)
        self.assertEqual(len(vault.control), 200)
        self.assertEqual(len(vault.docs), 1000)
        self.assertEqual(vault.docs["ru", "201"], ("", "A\nB"))
        self.assertEqual(vault, mldr(self.root, True))

    def test_long_document_grades(self):
        row = dict(
            query_id="7",
            query="title?",
            positive_passages=[{"docid": "01"}, {"docid": 2}],
            negative_passages=[{"docid": "03"}],
        )
        self.assertEqual(
            mldr_query(row, True)["judgments"],
            [dict(id="01", grade=1), dict(id="03", grade=0), dict(id="2", grade=1)],
        )
        row["negative_passages"].append({"docid": "01"})
        with self.assertRaisesRegex(ValueError, "conflict"):
            mldr_query(row, False)

    def test_invalid_labels(self):
        with self.assertRaisesRegex(ValueError, "conflict"):
            qrels([{"query-id": 1, "corpus-id": "09", "score": s} for s in [1, 0]])
        with self.assertRaisesRegex(ValueError, "missing positive"):
            write_vault(self.root, "scifact", {}, Vault({}, [query("en", 2, "?", {"9": 1})], []))


if __name__ == "__main__":
    unittest.main()
