NASM    ?= nasm
LD      := ld

LDFLAGS := --gc-sections -s -z noexecstack -z noseparate-code
BUILD   := build

# Stamp file tracks FAST_Q8 compile-time toggle so toggling rebuilds cleanly
FAST_Q8 ?= 1
FAST_Q8_STAMP := $(BUILD)/.fast_q8_$(FAST_Q8)

# --- Shared x86-64 NASM modules ---
SHARED_DIR := shared
AFLAGS     := -f elf64 -DFAST_Q8=$(FAST_Q8) -I$(SHARED_DIR)/

# --- Reference: original Qwen3-0.6B engine (kept until the MoE engine replaces it) ---
P1_DIR  := 01-qwen3-inference
TARGET  := $(BUILD)/asm-llm
TEST    := $(BUILD)/test_math

P1_SHARED_OBJS := \
	$(BUILD)/syscalls.o \
	$(BUILD)/math.o \
	$(BUILD)/matmul.o \
	$(BUILD)/threads.o \
	$(BUILD)/tokenizer.o \
	$(BUILD)/transformer.o

P1_OBJS := $(P1_SHARED_OBJS) $(BUILD)/main.o

TEST_OBJS := \
	$(BUILD)/syscalls.o \
	$(BUILD)/math.o \
	$(BUILD)/matmul.o \
	$(BUILD)/test_math.o

.PHONY: all inference test-math check moe test-kernels clean

all: inference $(TEST)

inference: $(TARGET)

test-math: $(TEST)

$(BUILD):
	mkdir -p $(BUILD)

$(FAST_Q8_STAMP): | $(BUILD)
	rm -f $(BUILD)/.fast_q8_* && touch $@

$(BUILD)/%.o: $(SHARED_DIR)/%.asm $(SHARED_DIR)/constants.inc $(FAST_Q8_STAMP) | $(BUILD)
	$(NASM) $(AFLAGS) $< -o $@

$(BUILD)/main.o: $(P1_DIR)/main.asm $(SHARED_DIR)/constants.inc | $(BUILD)
	$(NASM) $(AFLAGS) $< -o $@

$(BUILD)/test_math.o: $(P1_DIR)/test_math.asm $(SHARED_DIR)/constants.inc $(FAST_Q8_STAMP) | $(BUILD)
	$(NASM) $(AFLAGS) $< -o $@

$(TARGET): $(P1_OBJS)
	$(LD) $(LDFLAGS) $(P1_OBJS) -o $@

$(TEST): $(TEST_OBJS)
	$(LD) $(LDFLAGS) $(TEST_OBJS) -o $@

check: $(TARGET)
	ls -la $(TARGET)
	file $(TARGET)

# --- llm-asm-moe: Qwen3-30B-A3B MoE engine ---
MOE_DIR    := moe
MOE_BUILD  := $(BUILD)/moe
MOE_AFLAGS := -f elf64 -I$(SHARED_DIR)/ -I$(MOE_DIR)/
MOE_INC    := $(SHARED_DIR)/constants.inc $(MOE_DIR)/moe_constants.inc
MOE_TARGET := $(BUILD)/asm-moe

# shared/ modules without g_ctx or Q8_0 dependencies (transformer.o and threads.o
# belong to the reference engine only: they define their own g_ctx / Q8_0 pool)
MOE_SHARED_OBJS := \
	$(BUILD)/syscalls.o \
	$(BUILD)/math.o \
	$(BUILD)/matmul.o

MOE_CORE_OBJS := \
	$(MOE_BUILD)/kquants.o \
	$(MOE_BUILD)/router.o \
	$(MOE_BUILD)/attn.o \
	$(MOE_BUILD)/jobs.o \
	$(MOE_BUILD)/pool.o \
	$(MOE_BUILD)/model.o \
	$(MOE_BUILD)/sample.o \
	$(MOE_BUILD)/pretok.o

MOE_OBJS := \
	$(MOE_SHARED_OBJS) \
	$(BUILD)/tokenizer.o \
	$(MOE_CORE_OBJS) \
	$(MOE_BUILD)/dump.o \
	$(MOE_BUILD)/forward.o \
	$(MOE_BUILD)/session.o \
	$(MOE_BUILD)/chat.o \
	$(MOE_BUILD)/main.o

moe: $(MOE_TARGET)

$(MOE_BUILD)/pretok.o: $(MOE_DIR)/unicode_ranges.inc

$(MOE_BUILD):
	mkdir -p $(MOE_BUILD)

$(MOE_BUILD)/%.o: $(MOE_DIR)/%.asm $(MOE_INC) | $(MOE_BUILD)
	$(NASM) $(MOE_AFLAGS) $< -o $@

$(MOE_TARGET): $(MOE_OBJS)
	$(LD) $(LDFLAGS) $(MOE_OBJS) -o $@

KTEST      := $(BUILD)/test_kernels
KTEST_OBJS := \
	$(MOE_SHARED_OBJS) \
	$(MOE_CORE_OBJS) \
	$(BUILD)/tokenizer.o \
	$(MOE_BUILD)/test_kernels.o

test-kernels: $(KTEST)

$(MOE_BUILD)/test_kernels.o: tests/test_kernels.asm $(MOE_INC) | $(MOE_BUILD)
	$(NASM) $(MOE_AFLAGS) $< -o $@

$(KTEST): $(KTEST_OBJS)
	$(LD) $(LDFLAGS) $(KTEST_OBJS) -o $@

clean:
	rm -rf $(BUILD)
