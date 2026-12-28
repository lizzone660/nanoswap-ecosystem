import unittest
from generate_keeper_wallets import active_keeper_count, fisher_yates, gas_scaled_pacing_seconds, mode_for_market, next_keeper_index


class KeeperPoolTests(unittest.TestCase):
    def test_active_count_uses_point_three_usd_per_keeper_and_clamps(self):
        self.assertEqual(active_keeper_count(0.01), 1)
        self.assertEqual(active_keeper_count(30.0), 100)
        self.assertEqual(active_keeper_count(1000.0), 150)

    def test_fisher_yates_preserves_all_unique_indices(self):
        values = list(range(150))
        shuffled = fisher_yates(values)
        self.assertEqual(sorted(shuffled), values)
        self.assertEqual(len(set(shuffled)), 150)

    def test_queue_has_no_repeats_before_cycle_rollover(self):
        state = {}
        seen = set()
        for _ in range(150):
            index, state = next_keeper_index(state)
            self.assertNotIn(index, seen)
            seen.add(index)
        self.assertEqual(len(seen), 150)
        next_index, state = next_keeper_index(state)
        self.assertIn(next_index, range(150))
        self.assertEqual(state["cycle"], 2)

    def test_active_subset_queue_has_no_repeats(self):
        state = {}
        seen = set()
        for _ in range(100):
            index, state = next_keeper_index(state, 100)
            self.assertLess(index, 100)
            self.assertNotIn(index, seen)
            seen.add(index)
        self.assertEqual(len(seen), 100)

    def test_mode_switch_and_gas_pacing(self):
        self.assertEqual(mode_for_market(False), "CURVE_BOOSTER_MODE")
        self.assertEqual(mode_for_market(True), "TRI_DEX_ARBITRAGE")
        self.assertLess(gas_scaled_pacing_seconds(10), gas_scaled_pacing_seconds(1))


if __name__ == "__main__":
    unittest.main()
