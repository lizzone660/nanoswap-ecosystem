import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import social_launch_bot as bot


class SocialLaunchBotTests(unittest.TestCase):
    def test_all_onchain_event_names_are_supported(self):
        expected={"SocialLaunchCreated","TournamentCreated","TournamentJoined","SignalRoomCreated","SignalSubscribed","OtcOpened","OtcReleased","StreamCreated","StreamWithdrawn"}
        self.assertTrue(expected.issubset(bot.EVENT_NAMES))

    def test_authenticated_webhook_payload_normalizes_known_event(self):
        normalized=bot.handle_inbound({"event":"SocialLaunchCreated","payload":{"launchId":7}})
        self.assertEqual(normalized["event"],"SocialLaunchCreated")
        self.assertEqual(normalized["payload"]["launchId"],7)
        self.assertEqual(normalized["source"],"authenticated-webhook")

    def test_unknown_webhook_event_is_rejected(self):
        with self.assertRaises(ValueError):
            bot.handle_inbound({"event":"arbitrary.exec","payload":{}})

    def test_event_delivery_is_idempotent(self):
        with tempfile.TemporaryDirectory() as directory:
            old_path=bot.DB_PATH
            bot.DB_PATH=str(Path(directory)/"events.sqlite3")
            try:
                with patch.object(bot,"dispatch",return_value=True) as dispatch:
                    bot.persist_and_dispatch("tx:1","SocialLaunchCreated",{"event":"SocialLaunchCreated"})
                    bot.persist_and_dispatch("tx:1","SocialLaunchCreated",{"event":"SocialLaunchCreated"})
                    self.assertEqual(dispatch.call_count,1)
            finally:
                bot.DB_PATH=old_path


if __name__=="__main__":
    unittest.main()
