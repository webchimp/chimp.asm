NASM    ?= nasm
LD      := ld

LDFLAGS := --gc-sections -s -z noexecstack -z noseparate-code
BUILD   := build

# --- shared/: modules kept from llm.asm (alesha-pro/llm.asm, MIT) ---
SHARED_DIR := shared
AFLAGS     := -f elf64 -I$(SHARED_DIR)/

# --- llm-asm-moe: Qwen3-30B-A3B MoE engine ---
MOE_DIR    := moe
MOE_BUILD  := $(BUILD)/moe
MOE_AFLAGS := -f elf64 -I$(SHARED_DIR)/ -I$(MOE_DIR)/
MOE_INC    := $(SHARED_DIR)/constants.inc $(MOE_DIR)/moe_constants.inc
MOE_TARGET := $(BUILD)/asm-moe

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
	$(MOE_BUILD)/prof.o \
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
	$(MOE_BUILD)/special.o \
	$(MOE_BUILD)/serve.o \
	$(MOE_BUILD)/kvfile.o \
	$(MOE_BUILD)/main.o

KTEST      := $(BUILD)/test_kernels
KTEST_OBJS := \
	$(MOE_SHARED_OBJS) \
	$(MOE_CORE_OBJS) \
	$(BUILD)/tokenizer.o \
	$(MOE_BUILD)/test_kernels.o

.PHONY: all moe test-kernels clean

all: moe test-kernels

moe: $(MOE_TARGET)

test-kernels: $(KTEST)

$(BUILD):
	mkdir -p $(BUILD)

$(MOE_BUILD):
	mkdir -p $(MOE_BUILD)

$(BUILD)/%.o: $(SHARED_DIR)/%.asm $(SHARED_DIR)/constants.inc | $(BUILD)
	$(NASM) $(AFLAGS) $< -o $@

$(MOE_BUILD)/%.o: $(MOE_DIR)/%.asm $(MOE_INC) | $(MOE_BUILD)
	$(NASM) $(MOE_AFLAGS) $< -o $@

$(MOE_BUILD)/pretok.o: $(MOE_DIR)/unicode_ranges.inc

$(MOE_BUILD)/test_kernels.o: tests/test_kernels.asm $(MOE_INC) | $(MOE_BUILD)
	$(NASM) $(MOE_AFLAGS) $< -o $@

$(MOE_TARGET): $(MOE_OBJS)
	$(LD) $(LDFLAGS) $(MOE_OBJS) -o $@

$(KTEST): $(KTEST_OBJS)
	$(LD) $(LDFLAGS) $(KTEST_OBJS) -o $@

clean:
	rm -rf $(BUILD)
