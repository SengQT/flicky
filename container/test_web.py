import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest import mock

import web

FEED = b"<rss><channel><item><title>Ukraine truce holds</title><link>https://a.com/1</link></item></channel></rss>"


class WebTest(unittest.TestCase):
    def test_one_broken_feed_keeps_the_others(self):
        bodies = {web.FEEDS[0][0]: b"<html><p>Service error", web.FEEDS[1][0]: FEED}
        with mock.patch.object(web, "download_feed", lambda feed: bodies.get(feed[0])):
            self.assertEqual(web.news("Ukraine"), ["https://a.com/1"])

    def test_no_working_feed_is_an_error(self):
        with mock.patch.object(web, "download_feed", lambda feed: None):
            with self.assertRaises(ValueError):
                web.news("Ukraine")

    def test_slow_and_failing_jobs_do_not_lose_the_finished_one(self):
        def fail(_):
            raise ValueError("no")
        jobs = [(str, 1), (time.sleep, 1), (fail, 2)]
        self.assertEqual(web.finished(ThreadPoolExecutor(3), jobs, 0.3), ["1", None, None])

    def test_keeps_the_paragraph_that_holds_the_answer(self):
        text = "\n".join(["Intro."] + ["Filler sentence about sweat. " * 20] * 20 + ["The Asian gene removes odor."])
        self.assertIn("Asian gene", web.relevant(text, web.subject("Korean body odor") | web.subject("Asian genetics")))

    def test_a_page_that_cannot_be_read_is_skipped(self):
        with mock.patch.object(web.trafilatura, "extract", side_effect=RuntimeError("bad page")):
            self.assertIsNone(web.readable("https://a.com", "<p>x</p>", 1, set()))
