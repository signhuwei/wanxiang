ALTER TABLE devices ADD COLUMN route_pool_native_capabilities_json TEXT
  CHECK (route_pool_native_capabilities_json IS NULL OR json_valid(route_pool_native_capabilities_json));
