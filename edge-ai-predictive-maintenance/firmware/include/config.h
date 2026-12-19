#pragma once

#include <Arduino.h>

// ============================================================================
// Node Identity & Network Configuration
// ============================================================================
#define NODE_ID                 "node-edge-01"
#define NODE_CRITICALITY        "CRITICAL_PRIMARY"   // CRITICAL_PRIMARY | STANDARD_SECONDARY

#define WIFI_SSID               "YOUR_WIFI_SSID"
#define WIFI_PASSWORD           "YOUR_WIFI_PASSWORD"

#define MQTT_BROKER_HOST        "192.168.1.100"
#define MQTT_BROKER_PORT        1883
#define MQTT_USERNAME           ""                   // Leave empty if anonymous broker in dev
#define MQTT_PASSWORD           ""
#define MQTT_KEEPALIVE_SEC      15
#define MQTT_QOS_TELEMETRY      1                    // Native ESP-IDF esp_mqtt_client QoS 1

// NTP Configuration for IEEE End-to-End Timestamp Synchronization
#define NTP_SERVER_1            "pool.ntp.org"
#define NTP_SERVER_2            "time.nist.gov"
#define GMT_OFFSET_SEC          0
#define DAYLIGHT_OFFSET_SEC     0

// ============================================================================
// Hardware Pinout (ESP32-WROOM-32 DevKit v1)
// ============================================================================
// Shared I2C Bus 0 (BME280 @ 0x76, BH1750 @ 0x23, INA219 @ 0x40)
#define PIN_I2C_SDA             21
#define PIN_I2C_SCL             22
#define I2C_CLOCK_HZ            400000UL

#define BME280_I2C_ADDR         0x76
#define BH1750_I2C_ADDR         0x23
#define INA219_I2C_ADDR         0x40

// 2-Channel Solid-State Relay (SSR) Outputs (Non-strapping GPIOs)
#define PIN_SSR_POWER_ISOLATE   26    // HIGH = Load Energized (Normal), LOW = Load Isolated (Cut)
#define PIN_SSR_COOLING_FAN     27    // HIGH = Active Cooling ON,      LOW = Active Cooling OFF

// Status LED & Optional Hardware E-Stop
#define PIN_STATUS_LED          2
#define PIN_HW_ESTOP            33    // Active LOW with internal pull-up

// ============================================================================
// Timing, Watchdog & Local Autonomous Fail-Safe Thresholds
// ============================================================================
#define TELEMETRY_INTERVAL_MS       1000UL   // 1 Hz deterministic publish cadence
#define WDT_TIMEOUT_SECONDS         10       // Hardware watchdog reset timeout
#define RELAY_MIN_SWITCH_MS         1500UL   // Anti-chatter cooldown between relay toggles

// Local last-resort hardware safety cutoff (triggers even if Wi-Fi/MQTT is completely down)
#define LOCAL_HARD_CUTOFF_TEMP_C    95.0f
#define LOCAL_FAN_FAILSAFE_TEMP_C   70.0f
#define LOCAL_HARD_CUTOFF_CONSEC    3        // Consecutive readings before local hardware trip

// ============================================================================
// MQTT Topic Templates
// ============================================================================
#define TOPIC_TELEMETRY         "telemetry/node/" NODE_ID
#define TOPIC_STATUS_LWT        "status/node/"    NODE_ID
#define TOPIC_COMMAND           "command/node/"   NODE_ID
#define TOPIC_ACK               "ack/node/"       NODE_ID
