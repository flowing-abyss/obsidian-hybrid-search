"""Small, invented, offline examples for the data boundary."""
import unittest
from diagnose import compare_extraction
from report import compare, slices
from alignment import match, normalize_page
from prepare import paper, group_claims, claim_evidence, overlaps, paired_rows, sample, distractors


class Fixtures(unittest.TestCase):
    def test_questions_stay_out_of_articles_and_evidence_keeps_original_offsets(self):
        article = dict(title="📚 test", abstract="🌐", full_text=[
            dict(section_name="Design", paragraphs=["First.", "Second."])],
            figures_and_tables=[dict(caption="Table 1: summary")],
            qas=[dict(question="Question?", question_id="a", answers=[
                dict(annotation_id="b", answer=dict(unanswerable=False, evidence=["First.", "Second."])),
                dict(annotation_id="c", answer=dict(unanswerable=False, evidence=["FLOAT SELECTED: Table 1: summary"]))])])
        md, blocks, rows = paper("1212.10001", article)
        self.assertNotIn("Question", md)
        self.assertNotIn("FLOAT", md)
        self.assertEqual([[b["id"] for b in a["blocks"]] for a in rows[0]["answers"]],
                         [["0.0", "0.1"], ["caption.0"]])
        self.assertEqual(blocks["0.0"]["start"], 15)

    def test_claim_highlights_are_not_gold_when_pooled(self):
        item = dict(label="SUPPORT", provenance="pooling", sentences=[1])
        self.assertEqual(claim_evidence(item, ["Text.", "No."])["ranges"], [])
        item["provenance"] = "citation"
        self.assertEqual(claim_evidence(item, ["Text.", "No."])["ranges"], [(6, 9)])
        with self.assertRaises(ValueError):
            claim_evidence(item, ["Only one."])

    def test_overlap_includes_negation_and_shared_paper(self):
        q = dict(claim="A green tree does not help.", evidence={"22": {}})
        meta = dict(source_doc_id=4, cited_doc_ids=[1])
        old = [dict(id="7", text="A green tree does help.", judgments=[]),
               dict(id="8", text="Unrelated", judgments=[dict(id="22")])]
        self.assertEqual(overlaps(q, meta, old), dict(related=["7"], papers=["8"], exact=[]))

    def test_ambiguous_or_short_pages_are_never_silent_gold(self):
        paragraph = "The intuitive proof consists of two lemmas relating the final values."
        page = normalize_page("The intuitive proof consists of two lem-\nmas relating the ﬁnal values.")
        self.assertEqual(match(paragraph, ["", page])["page"], 2)
        self.assertEqual(match(paragraph, [page, page])["reason"], "ambiguous")
        self.assertEqual(match("proof", [page])["reason"], "short")

    def test_bootstrap_packs_related_questions_and_keeps_losses(self):
        rows = [dict(id=str(i), group=g, metrics=dict(ndcg10=n)) for i, g, n in
                [(1, "a", 1), (2, "a", 0), (3, "b", 0)]]
        other = [dict(r, metrics=dict(ndcg10=0)) for r in rows]
        result = compare(rows, other, "ndcg10")
        self.assertEqual(result["groups"], 2)
        self.assertEqual(result["losses"], ["1"])
        self.assertEqual(result["interval"], [-.5, 0])

    def test_multi_requires_every_valid_alternative_to_use_multiple_blocks(self):
        a = dict(blocks=[dict(kind='table'),dict(kind='paragraph')], unresolved=0, unanswerable=False)
        q = dict(task="paper", path="a.md", lang="en", answers=[a])
        self.assertIn("paper-en-multi", list(slices(q)))
        q["answers"].append(dict(a, blocks=[dict(kind='table')]))
        self.assertNotIn("paper-en-multi", list(slices(q)))

    def test_survival_requires_same_physical_page(self):
        body = "The intuitive proof consists of two lemmas relating the final values."
        block = dict(start=0, end=len(body), page=2)
        pages = [dict(text=body), dict(text="")]
        self.assertEqual(compare_extraction(body, [block], pages), [False])
        self.assertEqual(compare_extraction(body, [block], pages[::-1]), [True])

    def test_paired_markdown_has_exactly_the_pdf_answer_denominator(self):
        rows = [dict(path="1212.10001.pdf", group="1212.10001", answers=[
            dict(unresolved=0, blocks=[dict(page=3), dict(page=7)]),
            dict(unresolved=0, blocks=[dict(page=5), {}])])]
        paired = paired_rows(rows)
        self.assertEqual(paired[0]['path'], '1212.10001.md')
        self.assertEqual([a['unresolved'] for a in paired[0]['answers']], [0, 1])

    def test_small_dev_retains_global_questions_regardless_of_input_order(self):
        rows = {"2": dict(qas=[]), "1": dict(qas=[]), "9": dict(qas=[dict(question_id="a7d020120a00")])}
        self.assertIn("9", sample(rows, 1))
        self.assertEqual(list(sample(rows, 1)), list(sample(dict(reversed(rows.items())), 1)))

    def test_corpus_extension_excludes_candidates_and_is_nested(self):
        keys = ["11", "42", "900", "51", "87"]
        first = distractors(keys, {"11"}, 2)
        more = distractors(keys[::-1], {"11"}, 4)
        self.assertNotIn("11", first)
        self.assertEqual(len(first), 1)
        self.assertTrue(first < more)

    def test_related_claims_form_transitive_groups(self):
        claims = [{"id": i, "claim": txt, "evidence": ev} for i, txt, ev in [
            (1, "X does not slow Y", {"7": {}}), (2, "X slows Y", {"7": {}}),
            (3, "Y rises", {}), (4, "Different", {})]]
        meta = {i: dict(source_doc_id=s, cited_doc_ids=[]) for i, s in enumerate([8, 9, 9, 6], 1)}
        self.assertEqual(group_claims(claims[::-1], meta), {1: 1, 2: 1, 3: 1, 4: 4})


if __name__ == "__main__":
    unittest.main()
