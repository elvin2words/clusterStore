/*
 * Host tests for the node-firmware event journal and CRC32 that are linked
 * into the STM32 images. Ported from the retired lib/journal tests so the
 * shipped implementation carries the same wrap-around coverage.
 */
#include "cluster_crc32.h"
#include "cluster_event_journal.h"
#include "cs_test.h"

#include <string.h>

#define TEST_JOURNAL_CAPACITY 4U

typedef struct {
    unsigned flush_count;
    cluster_event_journal_metadata_t last_metadata;
    bool fail_next;
} flush_probe_t;

static bool probe_flush(void *context,
                        const cluster_event_record_t *records,
                        uint16_t capacity,
                        const cluster_event_journal_metadata_t *metadata) {
    flush_probe_t *probe = (flush_probe_t *)context;
    (void)records;
    (void)capacity;
    probe->flush_count += 1U;
    probe->last_metadata = *metadata;
    if (probe->fail_next) {
        probe->fail_next = false;
        return false;
    }
    return true;
}

static cluster_event_record_t make_event(uint16_t code, int32_t value) {
    cluster_event_record_t record;
    memset(&record, 0, sizeof(record));
    record.event_code = code;
    record.severity = CLUSTER_EVENT_SEVERITY_INFO;
    record.value_a = value;
    return record;
}

static int test_append_assigns_monotonic_sequence(void) {
    cluster_event_record_t storage[TEST_JOURNAL_CAPACITY];
    cluster_event_journal_t journal;
    cluster_event_record_t event = make_event(CLUSTER_EVENT_BOOT, 0);
    cluster_event_record_t read_back;

    cluster_event_journal_init(&journal, storage, TEST_JOURNAL_CAPACITY, NULL, NULL);
    CS_TEST_ASSERT_FALSE(cluster_event_journal_latest(&journal, &read_back));

    CS_TEST_ASSERT_TRUE(cluster_event_journal_append(&journal, &event));
    CS_TEST_ASSERT_TRUE(cluster_event_journal_append(&journal, &event));
    CS_TEST_ASSERT_TRUE(cluster_event_journal_read(&journal, 0U, &read_back));
    CS_TEST_ASSERT_EQ_U32(read_back.sequence, 1U);
    CS_TEST_ASSERT_TRUE(cluster_event_journal_latest(&journal, &read_back));
    CS_TEST_ASSERT_EQ_U32(read_back.sequence, 2U);
    CS_TEST_ASSERT_FALSE(cluster_event_journal_read(&journal, 2U, &read_back));
    return EXIT_SUCCESS;
}

static int test_wrap_overwrites_oldest_and_keeps_order(void) {
    cluster_event_record_t storage[TEST_JOURNAL_CAPACITY];
    cluster_event_journal_t journal;
    cluster_event_record_t read_back;
    int32_t value;

    cluster_event_journal_init(&journal, storage, TEST_JOURNAL_CAPACITY, NULL, NULL);
    for (value = 1; value <= 6; value++) {
        cluster_event_record_t event = make_event(CLUSTER_EVENT_COMMAND_ACCEPTED, value);
        CS_TEST_ASSERT_TRUE(cluster_event_journal_append(&journal, &event));
    }

    CS_TEST_ASSERT_EQ_U32(journal.count, TEST_JOURNAL_CAPACITY);
    /* Oldest surviving entry is the 3rd append; newest is the 6th. */
    CS_TEST_ASSERT_TRUE(cluster_event_journal_read(&journal, 0U, &read_back));
    CS_TEST_ASSERT_EQ_U32(read_back.value_a, 3);
    CS_TEST_ASSERT_EQ_U32(read_back.sequence, 3U);
    CS_TEST_ASSERT_TRUE(cluster_event_journal_latest(&journal, &read_back));
    CS_TEST_ASSERT_EQ_U32(read_back.value_a, 6);
    CS_TEST_ASSERT_EQ_U32(read_back.sequence, 6U);

    for (value = 0; value < (int32_t)TEST_JOURNAL_CAPACITY - 1; value++) {
        cluster_event_record_t newer;
        CS_TEST_ASSERT_TRUE(cluster_event_journal_read(&journal, (uint16_t)value, &read_back));
        CS_TEST_ASSERT_TRUE(cluster_event_journal_read(&journal, (uint16_t)(value + 1), &newer));
        CS_TEST_ASSERT_EQ_U32(newer.sequence, read_back.sequence + 1U);
    }
    return EXIT_SUCCESS;
}

static int test_restore_resumes_from_persisted_metadata(void) {
    cluster_event_record_t storage[TEST_JOURNAL_CAPACITY];
    cluster_event_journal_t journal;
    cluster_event_journal_t restored;
    cluster_event_journal_metadata_t metadata;
    cluster_event_record_t read_back;
    cluster_event_record_t event = make_event(CLUSTER_EVENT_OTA_TRIAL, 7);
    int i;

    cluster_event_journal_init(&journal, storage, TEST_JOURNAL_CAPACITY, NULL, NULL);
    for (i = 0; i < 5; i++) {
        CS_TEST_ASSERT_TRUE(cluster_event_journal_append(&journal, &event));
    }
    metadata = cluster_event_journal_metadata(&journal);

    /* Simulate a reboot: same backing storage, fresh journal object. */
    cluster_event_journal_init(&restored, storage, TEST_JOURNAL_CAPACITY, NULL, NULL);
    cluster_event_journal_restore(&restored, &metadata);
    CS_TEST_ASSERT_EQ_U32(restored.count, TEST_JOURNAL_CAPACITY);
    CS_TEST_ASSERT_TRUE(cluster_event_journal_append(&restored, &event));
    CS_TEST_ASSERT_TRUE(cluster_event_journal_latest(&restored, &read_back));
    CS_TEST_ASSERT_EQ_U32(read_back.sequence, 6U);

    /* Corrupt metadata must be clamped, never index out of bounds. */
    metadata.head = 999U;
    metadata.count = 999U;
    metadata.next_sequence = 0U;
    cluster_event_journal_restore(&restored, &metadata);
    CS_TEST_ASSERT_TRUE(restored.head < TEST_JOURNAL_CAPACITY);
    CS_TEST_ASSERT_EQ_U32(restored.count, TEST_JOURNAL_CAPACITY);
    CS_TEST_ASSERT_EQ_U32(restored.next_sequence, 1U);
    return EXIT_SUCCESS;
}

static int test_flush_receives_metadata_and_failure_propagates(void) {
    cluster_event_record_t storage[TEST_JOURNAL_CAPACITY];
    cluster_event_journal_t journal;
    flush_probe_t probe;
    cluster_event_record_t event = make_event(CLUSTER_EVENT_CONTACTOR_WELDED, 1);

    memset(&probe, 0, sizeof(probe));
    cluster_event_journal_init(&journal, storage, TEST_JOURNAL_CAPACITY, probe_flush, &probe);
    CS_TEST_ASSERT_TRUE(cluster_event_journal_append(&journal, &event));
    CS_TEST_ASSERT_EQ_U32(probe.flush_count, 1U);
    CS_TEST_ASSERT_EQ_U32(probe.last_metadata.count, 1U);
    CS_TEST_ASSERT_EQ_U32(probe.last_metadata.next_sequence, 2U);

    probe.fail_next = true;
    CS_TEST_ASSERT_FALSE(cluster_event_journal_append(&journal, &event));
    CS_TEST_ASSERT_EQ_U32(probe.flush_count, 2U);
    return EXIT_SUCCESS;
}

static int test_crc32_matches_standard_check_value(void) {
    static const char check_input[] = "123456789";
    uint32_t crc;

    /* IEEE 802.3 CRC-32 check value. */
    CS_TEST_ASSERT_EQ_U32(cluster_crc32_compute(check_input, 9U), 0xCBF43926UL);

    crc = cluster_crc32_seed();
    crc = cluster_crc32_update(crc, check_input, 4U);
    crc = cluster_crc32_update(crc, check_input + 4, 5U);
    CS_TEST_ASSERT_EQ_U32(cluster_crc32_finalize(crc), 0xCBF43926UL);
    return EXIT_SUCCESS;
}

int main(void) {
    int result = EXIT_SUCCESS;
    if (test_append_assigns_monotonic_sequence() != EXIT_SUCCESS) { result = EXIT_FAILURE; }
    if (test_wrap_overwrites_oldest_and_keeps_order() != EXIT_SUCCESS) { result = EXIT_FAILURE; }
    if (test_restore_resumes_from_persisted_metadata() != EXIT_SUCCESS) { result = EXIT_FAILURE; }
    if (test_flush_receives_metadata_and_failure_propagates() != EXIT_SUCCESS) { result = EXIT_FAILURE; }
    if (test_crc32_matches_standard_check_value() != EXIT_SUCCESS) { result = EXIT_FAILURE; }
    return result;
}
